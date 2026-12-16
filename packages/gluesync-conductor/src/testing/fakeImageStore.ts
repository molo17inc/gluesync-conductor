/* eslint-disable functional/immutable-data -- a fake engine keeps its images in a mutable list on purpose */
import type { ContainerInfo } from 'dockerode';
import type { PruneDocker } from '../helpers/pruneStackImages/pruneStackImages.model';

export type FakeImage = Readonly<{
  id: string;
  tags?: ReadonlyArray<string>;
  digests?: ReadonlyArray<string>;
  // MB, unique to this image unless `sharedMb` says otherwise
  mb?: number;
  sharedMb?: number;
}>;

export type FakeImageStore = {
  // Only the calls the prune makes; typed as the engine for the helper
  docker: PruneDocker;
  // Image ids still on the host
  remaining: () => string[];
  // Every reference removal asked for, in order
  removals: string[];
  listImagesOptions: unknown[];
  pruneCalls: unknown[];
};

const MB = 1024 * 1024;

/**
 * An engine that answers image and container listings and removes an image
 * the way Docker does without force: a tag is untagged and the image deleted
 * with its last tag; an id is refused while tags remain; an image a container
 * uses is refused with 409. `failing` references throw.
 */
const fakeImageStore = (
  images: ReadonlyArray<FakeImage>,
  usedIds: ReadonlyArray<string> = [],
  failing: ReadonlyArray<string> = [],
): FakeImageStore => {
  const store = new Map(
    images.map(image => [
      image.id,
      { ...image, tags: [...(image.tags ?? [])] },
    ]),
  );
  const removals: string[] = [];
  const listImagesOptions: unknown[] = [];
  const pruneCalls: unknown[] = [];

  const conflict = (message: string): Error =>
    Object.assign(new Error(message), { statusCode: 409 });

  const remove = async (reference: string): Promise<unknown> => {
    removals.push(reference);
    if (failing.includes(reference)) {
      throw new Error(`cannot remove ${reference}`);
    }
    const byId = store.get(reference);
    const image =
      byId ?? [...store.values()].find(i => i.tags.includes(reference));
    if (!image) {
      throw Object.assign(new Error(`No such image: ${reference}`), {
        statusCode: 404,
      });
    }
    if (usedIds.includes(image.id)) {
      throw conflict(`image is being used by a container: ${reference}`);
    }
    if (byId && image.tags.length > 0) {
      throw conflict(`image is referenced in multiple repositories`);
    }
    image.tags = image.tags.filter(tag => tag !== reference);
    if (image.tags.length === 0) {
      store.delete(image.id);
    }
    return [{ Untagged: reference }];
  };

  const docker = {
    listImages: async (opts?: unknown) => {
      listImagesOptions.push(opts);
      return [...store.values()].map(image => ({
        Id: image.id,
        ParentId: '',
        RepoTags: image.tags.length > 0 ? [...image.tags] : ['<none>:<none>'],
        RepoDigests: [...(image.digests ?? [])],
        Created: 0,
        Size: (image.mb ?? 0) * MB,
        VirtualSize: (image.mb ?? 0) * MB,
        SharedSize: (image.sharedMb ?? 0) * MB,
        Labels: {},
        Containers: usedIds.includes(image.id) ? 1 : 0,
      }));
    },
    listContainers: async () =>
      usedIds.map(
        (id, index) => ({ Id: `c${index}`, ImageID: id }) as ContainerInfo,
      ),
    getImage: (reference: string) => ({ remove: () => remove(reference) }),
    pruneImages: async (opts?: unknown) => {
      pruneCalls.push(opts);
      return { ImagesDeleted: [], SpaceReclaimed: 0 };
    },
  };

  return {
    docker: docker as unknown as PruneDocker,
    remaining: () => [...store.keys()],
    removals,
    listImagesOptions,
    pruneCalls,
  };
};

export default fakeImageStore;
