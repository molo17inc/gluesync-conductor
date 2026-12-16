import os from 'node:os';
import type { ContainerInfo, ImageInfo, ListImagesOptions } from 'dockerode';
import compareImageTags from '../imageTagOrder/imageTagOrder';
import { TagOrder } from '../imageTagOrder/imageTagOrder.model';
import parseImage from '../parseImage/parseImage';
import { qualifiedImageName } from '../containerRuntime/canonicalImage';
import { getLogger } from '../../utils/logger';
import { LabelPrefix, RawComposeFile } from '../../models/composeFile.model';
import {
  ImagePruneMode,
  PrunableImage,
  PruneDocker,
  PruneOutcome,
  PruneStackImages,
} from './pruneStackImages.model';

export const IMAGE_PRUNE_ENV = 'UPDATE_IMAGE_PRUNE';

const MODES: ReadonlySet<string> = new Set(['stack', 'all', 'off']);
const NONE_REFERENCE = /^<none>[:@]<none>$/;
// A leading `v` (`traefik:v3.7.20`, `prom/prometheus:v3.5.0`) is not part of
// the version the shared comparator reads
const V_PREFIX = /^v\d/;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** `UPDATE_IMAGE_PRUNE`, `stack` when unset or not one of the three. */
export const getImagePruneMode = (): ImagePruneMode => {
  const value = process.env[IMAGE_PRUNE_ENV]?.trim().toLowerCase() ?? '';

  if (value === '' || MODES.has(value)) {
    return (value || 'stack') as ImagePruneMode;
  }

  getLogger().warn(
    `[image-prune] ${IMAGE_PRUNE_ENV}=${value} is not stack, all or off: pruning the stack's images only`,
  );

  return 'stack';
};

/**
 * One name per repository, whatever the runtime prints: Podman lists
 * `docker.io/molo17/x`, Docker `molo17/x`, and an official image is
 * `docker.io/library/traefik` once qualified. Empty when there is none.
 */
export const repositoryKey = (reference: string): string => {
  if (!reference) {
    return '';
  }

  const { registry, repository } = parseImage(qualifiedImageName(reference));

  return repository ? `${registry}/${repository}` : '';
};

// The repositories of every service the compose file names: the stack's
// images, and the only ones this prune may touch
const stackRepositories = (
  compose: Readonly<RawComposeFile>,
): ReadonlySet<string> =>
  new Set(
    Object.values(compose.services ?? {})
      .map(service => service?.image)
      .filter((image): image is string => typeof image === 'string')
      .map(repositoryKey)
      .filter(key => key !== ''),
  );

const orderTags = (a: string, b: string): TagOrder => {
  if (V_PREFIX.test(a) !== V_PREFIX.test(b)) {
    return 'unknown';
  }

  return V_PREFIX.test(a)
    ? compareImageTags(a.slice(1), b.slice(1))
    : compareImageTags(a, b);
};

const tagsOf = (image: Readonly<ImageInfo>): ReadonlyArray<string> =>
  (image.RepoTags ?? []).filter(tag => !NONE_REFERENCE.test(tag));

const digestsOf = (image: Readonly<ImageInfo>): ReadonlyArray<string> =>
  (image.RepoDigests ?? []).filter(digest => !NONE_REFERENCE.test(digest));

// Repository → the tags some container (running or stopped) uses
const tagsInUse = (
  images: ReadonlyArray<Readonly<ImageInfo>>,
  usedIds: ReadonlySet<string>,
): ReadonlyMap<string, ReadonlyArray<string>> =>
  images
    .filter(image => usedIds.has(image.Id))
    .flatMap(tagsOf)
    .reduce((byRepository, reference) => {
      const key = repositoryKey(reference);
      const { tag } = parseImage(reference);

      return new Map([
        ...byRepository,
        [key, [...(byRepository.get(key) ?? []), tag]],
      ]);
    }, new Map<string, ReadonlyArray<string>>());

/**
 * Whether an image no container uses is an older version of a stack image:
 * every name it has is in a stack repository, every tag is older than a tag a
 * container of that repository runs, and an untagged one belongs to a
 * repository a container runs. An untagged image a stack container ran before
 * the update is the stack's too, even with no name left: on Docker's
 * containerd image store an image whose tag moved keeps neither tag nor
 * digest. An image that also carries a name outside the stack, or a tag that
 * cannot be ordered (`latest`, `lts`), is kept.
 */
const isOlderStackImage = (
  image: Readonly<ImageInfo>,
  stack: ReadonlySet<string>,
  inUse: ReadonlyMap<string, ReadonlyArray<string>>,
  ranBefore: ReadonlySet<string>,
): boolean => {
  const tags = tagsOf(image);
  const repositories = [...tags, ...digestsOf(image)].map(repositoryKey);

  if (tags.length === 0 && ranBefore.has(image.Id)) {
    return repositories.every(key => stack.has(key));
  }

  if (
    repositories.length === 0 ||
    !repositories.every(key => stack.has(key) && inUse.has(key))
  ) {
    return false;
  }

  return tags.every(reference => {
    const { tag } = parseImage(reference);

    return (inUse.get(repositoryKey(reference)) ?? []).some(
      running => orderTags(tag, running) === 'older',
    );
  });
};

const uniqueBytes = (image: Readonly<ImageInfo>): number =>
  Math.max(0, image.Size - Math.max(0, image.SharedSize ?? 0));

/**
 * The images `stack` mode removes, with nothing removed yet. Exported for the
 * specs and for whoever wants to see what an update would prune.
 */
export const findPrunableImages = async (
  docker: Readonly<PruneDocker>,
  compose: Readonly<RawComposeFile>,
  ranBefore: ReadonlySet<string> = new Set(),
): Promise<ReadonlyArray<PrunableImage>> => {
  const stack = stackRepositories(compose);

  if (stack.size === 0) {
    return [];
  }

  // Stopped containers count: `docker start` needs their image
  const [containers, images] = await Promise.all([
    docker.listContainers({ all: true }),
    // The Engine API's `shared-size` query parameter, which dockerode passes
    // on but does not type: without it SharedSize is -1
    docker.listImages({ 'shared-size': true } as ListImagesOptions),
  ]);
  const usedIds = new Set(containers.map(container => container.ImageID));
  const inUse = tagsInUse(images, usedIds);

  return images
    .filter(image => !usedIds.has(image.Id))
    .filter(image => isOlderStackImage(image, stack, inUse, ranBefore))
    .map(image => {
      const tags = tagsOf(image);

      return {
        id: image.Id,
        references: tags.length > 0 ? tags : [image.Id],
        uniqueBytes: uniqueBytes(image),
      };
    });
};

// Never forced: a container created meanwhile keeps its image, and a forced
// removal would untag names this prune did not look at
const removeImage = async (
  docker: Readonly<PruneDocker>,
  image: PrunableImage,
): Promise<boolean> =>
  image.references
    .reduce(
      (previous, reference) =>
        previous.then(() => docker.getImage(reference).remove()),
      Promise.resolve<unknown>(undefined),
    )
    .then(() => true)
    .catch((error: unknown) => {
      getLogger().warn(
        { image: image.references.join(', '), error: errorMessage(error) },
        '[image-prune] could not remove an older stack image: kept',
      );

      return false;
    });

const prunedText = (count: number, bytes: number): string =>
  `Pruned ${count} images, and reclaimed ${(bytes / (1024 * 1024)).toFixed(2)} MB disk space successfully`;

// One at a time: removals of images sharing layers would race each other
const removeAll = async (
  docker: Readonly<PruneDocker>,
  images: ReadonlyArray<PrunableImage>,
): Promise<ReadonlyArray<PrunableImage>> =>
  images.reduce(async (removedSoFar, image) => {
    const removed = await removedSoFar;

    return (await removeImage(docker, image)) ? [...removed, image] : removed;
  }, Promise.resolve<ReadonlyArray<PrunableImage>>([]));

/**
 * Removes older versions of the stack's own images (the repositories the
 * compose files name), never an image a container uses, never an image of any
 * other repository on the host. The space is what Docker reports as not shared
 * with another image. A failure is reported, never thrown.
 */
const pruneStackImages: PruneStackImages = async (
  docker,
  compose,
  ranBefore = new Set(),
) => {
  const logger = getLogger();

  try {
    const candidates = await findPrunableImages(docker, compose, ranBefore);
    const removed = await removeAll(docker, candidates);

    logger.info(
      {
        removed: removed.flatMap(image => image.references),
        kept: candidates.length - removed.length,
      },
      `[image-prune] removed ${removed.length} older stack images`,
    );

    if (removed.length === 0 && candidates.length > 0) {
      return {
        pruneError: `Could not remove ${candidates.length} older images of the stack: see the Conductor log`,
      };
    }

    return removed.length > 0
      ? {
          pruneResult: prunedText(
            removed.length,
            removed.reduce((total, image) => total + image.uniqueBytes, 0),
          ),
        }
      : {};
  } catch (error) {
    return { pruneError: errorMessage(error) };
  }
};

/**
 * `docker image prune -a -f`: every image no container uses, on the whole
 * host. Only with `UPDATE_IMAGE_PRUNE=all`.
 */
export const pruneAllUnusedImages = (
  docker: Readonly<PruneDocker>,
): Promise<PruneOutcome> =>
  docker
    .pruneImages({ force: true, filters: { dangling: { false: true } } })
    .then((result): PruneOutcome => {
      const deletedCount = result.ImagesDeleted?.length ?? 0;

      return deletedCount > 0
        ? { pruneResult: prunedText(deletedCount, result.SpaceReclaimed) }
        : {};
    })
    .catch(
      (error: unknown): PruneOutcome => ({
        pruneError: errorMessage(error),
      }),
    );

const COMPOSE_SERVICE_LABEL = `${LabelPrefix.COMPOSE}.service`;
const COMPOSE_PROJECT_LABEL = `${LabelPrefix.COMPOSE}.project`;

// This Conductor's own container among the listed ones: Docker sets the
// container hostname to the short id, or to the name given in the compose file
const isSelf = (container: Readonly<ContainerInfo>, hostname: string) =>
  hostname !== '' &&
  (container.Id.startsWith(hostname) ||
    (container.Names ?? []).includes(`/${hostname}`));

/**
 * The image ids the containers of the compose file's services run, read before
 * an update: once the update moved a tag, an old image may have no name left
 * to tell it is the stack's. Only containers of this Conductor's own compose
 * project count, so a same-named service of another project never does. Empty
 * when the project or Docker's answer is unknown; never throws.
 */
export const stackImageIds = async (
  docker: Readonly<PruneDocker>,
  compose: Readonly<RawComposeFile>,
  hostname: string = os.hostname(),
): Promise<ReadonlySet<string>> => {
  const services = new Set(Object.keys(compose.services ?? {}));

  try {
    const containers = await docker.listContainers({ all: true });
    const project = containers.find(container => isSelf(container, hostname))
      ?.Labels?.[COMPOSE_PROJECT_LABEL];

    if (!project) {
      getLogger().info(
        "[image-prune] the Conductor's own compose project is unknown: only images that still have a name will be pruned",
      );

      return new Set();
    }

    return new Set(
      containers
        .filter(
          container =>
            container.Labels?.[COMPOSE_PROJECT_LABEL] === project &&
            services.has(container.Labels?.[COMPOSE_SERVICE_LABEL] ?? ''),
        )
        .map(container => container.ImageID),
    );
  } catch (error) {
    getLogger().warn(
      { error: errorMessage(error) },
      '[image-prune] could not list the containers before the update: only images that still have a name will be pruned',
    );

    return new Set();
  }
};

/** The post-update prune, as `UPDATE_IMAGE_PRUNE` says. */
export const pruneAfterUpdate = (
  docker: Readonly<PruneDocker>,
  compose: Readonly<RawComposeFile>,
  ranBefore: ReadonlySet<string> = new Set(),
): Promise<PruneOutcome> => {
  const mode = getImagePruneMode();

  if (mode === 'off') {
    getLogger().info(
      `[image-prune] ${IMAGE_PRUNE_ENV}=off: no image is pruned`,
    );

    return Promise.resolve({});
  }

  if (mode === 'all') {
    getLogger().warn(
      `[image-prune] ${IMAGE_PRUNE_ENV}=all: pruning every unused image on the host, not only the stack's`,
    );

    return pruneAllUnusedImages(docker);
  }

  return pruneStackImages(docker, compose, ranBefore);
};

export default pruneStackImages;
