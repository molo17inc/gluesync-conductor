import { RawComposeService } from '../../models/composeFile.model';
import detectCpuSupportsX8664V3 from '../detectCpuSupportsX86_64V3/detectCpuSupportsX86_64V3';
import dockerImageLookup, {
  ImageLookup,
} from '../dockerImageLookup/dockerImageLookup';
import imageRunsHere from '../imageRunsHere/imageRunsHere';
import parseImage from '../parseImage/parseImage';
import { getLogger } from '../../utils/logger';

export type ApplyCpuCompatibilityResult = {
  services: Readonly<Record<string, RawComposeService>>;
  updatedIds: ReadonlyArray<string>;
};

export type LookupImage = (image: string) => Promise<ImageLookup>;

export type ApplyCpuCompatibilityToImage = (
  services: Readonly<Record<string, RawComposeService>>,
  serviceIds: ReadonlyArray<string>,
  isWindows: boolean,
  lookupImage?: LookupImage,
) => Promise<ApplyCpuCompatibilityResult>;

const DEBIAN_SUFFIX = '-debian';

/**
 * The `-debian` variant each product takes on an old CPU, and what to do when
 * nobody can tell whether that tag exists (registry unreachable, refusing
 * the daemon's credentials, a non-Docker Hub image on Podman):
 * - Core Hub publishes it with its releases, and its plain image may not
 *   run on such a CPU: it moves, as it always did, unless a container of the
 *   plain image already runs here (an earlier start found no `-debian` and
 *   kept it: one start with the registry down must not undo that);
 * - Chronos has it only from 0.3.2 on (beta 0.1.68, alpha 0.0.325): it stays.
 */
const MOVE_WHEN_UNKNOWN: ReadonlyMap<string, boolean> = new Map([
  ['gluesync-core-hub', true],
  ['gluesync-chronos', false],
]);

// Warnings already logged by a lookup of `lookupOncePerImage`: adoption runs
// the rules twice with it and one start says each thing once
const warnedBy = new WeakMap<LookupImage, Set<string>>();

const warnOnce = (lookupImage: LookupImage, message: string): void => {
  const warned = warnedBy.get(lookupImage);

  if (warned?.has(message)) {
    return;
  }
  warned?.add(message);
  getLogger().warn(message);
};

/**
 * `-debian` image of Core Hub or Chronos for this CPU. On an old CPU the
 * suffix is added unless the registry answers that the tag does not exist (a
 * registry mirror, a build never published as `-debian`): a compose naming a
 * missing tag fails every later recreate with `manifest unknown`. When the
 * lookup cannot tell, `MOVE_WHEN_UNKNOWN` decides, and a plain image already
 * running here stays. On a v3 CPU the suffix is
 * removed, without asking: the plain tag is the one always published.
 * - untagged is `latest`
 * - a digest pin or a Compose-interpolated tag is the customer's: left alone
 */
const debianVariantImage = async (
  image: string,
  cpuSupportsV3: boolean,
  lookupImage: LookupImage,
  // Defaults to `MOVE_WHEN_UNKNOWN` for the product
  moveWhenUnknown?: boolean,
): Promise<string> => {
  const { fullName, tag, digest, interpolatedTag, imageName } =
    parseImage(image);

  if (digest || interpolatedTag) {
    return image;
  }

  const hasDebianSuffix = tag.endsWith(DEBIAN_SUFFIX);

  if (cpuSupportsV3) {
    return hasDebianSuffix
      ? `${fullName}:${tag.slice(0, -DEBIAN_SUFFIX.length)}`
      : image;
  }

  if (hasDebianSuffix) {
    return image;
  }

  const candidate = `${fullName}:${tag || 'latest'}${DEBIAN_SUFFIX}`;
  const lookup = await lookupImage(candidate);

  if (lookup === 'found') {
    return candidate;
  }

  if (lookup === 'missing') {
    warnOnce(
      lookupImage,
      `[CPU] ${candidate} does not exist, keeping ${image}: the registry has no -debian variant of this tag.`,
    );
    return image;
  }

  const move =
    (moveWhenUnknown ?? MOVE_WHEN_UNKNOWN.get(imageName) ?? false) &&
    !(await imageRunsHere(image));

  warnOnce(
    lookupImage,
    `[CPU] could not check whether ${candidate} exists (registry not reachable or refused), ${
      move ? `moving ${image} to it` : `keeping ${image}`
    }.`,
  );
  return move ? candidate : image;
};

/**
 * `lookup` asked once per image: adoption applies the CPU rules twice in one
 * run (labelled services, then all of them), and each lookup can take the
 * registry timeout; its outcome is logged once.
 */
export const lookupOncePerImage = (
  lookup: LookupImage = dockerImageLookup,
): LookupImage => {
  const answers = new Map<string, Promise<ImageLookup>>();

  const once: LookupImage = image => {
    const known = answers.get(image);
    if (known) {
      return known;
    }
    const answer = lookup(image);
    // eslint-disable-next-line functional/immutable-data -- a per-run cache
    answers.set(image, answer);
    return answer;
  };

  warnedBy.set(once, new Set());
  return once;
};

/**
 * Image of a Core Hub or Chronos service for this host's CPU. Any other image
 * comes back untouched.
 */
export const cpuCompatibleImage = async (
  image: string,
  cpuSupportsV3: boolean,
  lookupImage: LookupImage = dockerImageLookup,
): Promise<string> => {
  const { imageName } = parseImage(image);

  return MOVE_WHEN_UNKNOWN.has(imageName)
    ? debianVariantImage(image, cpuSupportsV3, lookupImage)
    : image;
};

/**
 * Image a Core Hub or Chronos service must have after an update to `image`
 * (already on the new version): `-debian` on an old Linux CPU when that tag
 * is found (a plain tag kept because the old version had no `-debian`, the
 * new one may have it), else as is, even when the lookup cannot tell. It
 * only ever adds the suffix: an image that already has it keeps it, and no
 * other service is touched.
 */
export const cpuCompatibleUpdateImage = async (
  image: string,
  isWindows: boolean,
  lookupImage: LookupImage = dockerImageLookup,
): Promise<string> => {
  const { imageName, tag } = parseImage(image);

  if (
    isWindows ||
    !MOVE_WHEN_UNKNOWN.has(imageName) ||
    tag.endsWith(DEBIAN_SUFFIX)
  ) {
    return image;
  }

  const cpuSupportsV3 = detectCpuSupportsX8664V3();

  // A plain tag here is one adoption kept (or a v3 CPU wrote): only a found
  // `-debian` moves it, a registry blip does not
  return cpuSupportsV3
    ? image
    : debianVariantImage(image, cpuSupportsV3, lookupImage, false);
};

/**
 * Applies CPU compatibility suffix (-debian) to core-hub and chronos images
 * ONLY when running on Linux AND CPU does NOT support x86-64-v3 (and removes
 * it on a CPU that does). The suffix is not added when the registry says
 * the `-debian` image does not exist (see `debianVariantImage`).
 *
 * Mirrors the style of addGluesyncHostToAgents and other service mutators.
 */
const applyCpuCompatibilityToImage: ApplyCpuCompatibilityToImage = async (
  services,
  serviceIds,
  isWindows,
  lookupImage = dockerImageLookup,
) => {
  if (isWindows) {
    return { services, updatedIds: [] };
  }

  const cpuSupportsV3 = detectCpuSupportsX8664V3();

  const changes = await Promise.all(
    serviceIds.map(async id => {
      const service = services[id];
      if (!service) {
        return null;
      }

      const nextImage = await cpuCompatibleImage(
        service.image,
        cpuSupportsV3,
        lookupImage,
      );

      return nextImage === service.image
        ? null
        : ([id, { ...service, image: nextImage }] as const);
    }),
  );

  const updated = changes.filter(
    (change): change is NonNullable<typeof change> => change !== null,
  );

  return updated.length === 0
    ? { services, updatedIds: [] }
    : {
        services: { ...services, ...Object.fromEntries(updated) },
        updatedIds: updated.map(([id]) => id),
      };
};

export default applyCpuCompatibilityToImage;
