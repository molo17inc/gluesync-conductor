import type Docker from 'dockerode';
import { getDocker } from '../../utils/docker/getDocker';
import {
  dockerHubManifest,
  isDistributionUnavailable,
  isDockerHubImage,
} from '../dockerHubRegistry/dockerHubManifest';

type LookupOptions = Readonly<{
  docker?: Readonly<Docker>;
  timeoutMs?: number;
}>;

export type ImageLookup = 'found' | 'missing' | 'unknown';

export type DockerImageLookup = (
  image: string,
  options?: LookupOptions,
) => Promise<ImageLookup>;

export type DockerImageExists = (
  image: string,
  options?: LookupOptions,
) => Promise<boolean>;

const DEFAULT_TIMEOUT_MS = 10_000;

// The timer is cleared as soon as the lookup settles, so it never keeps the
// process alive
const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  const timer: { id?: NodeJS.Timeout } = {};

  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      // eslint-disable-next-line functional/immutable-data -- handle needed to clear the timer
      timer.id = setTimeout(
        () => reject(new Error(`Timeout after ${ms}ms`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer.id));
};

// The registry's own answer that the tag (or the repository) is not there,
// as the daemon passes it on: `404 manifest unknown: manifest unknown`. Not to
// be confused with Podman's `404 page not found`, an API it does not have.
const REGISTRY_SAYS_MISSING = /\b(manifest|name) unknown\b/i;

const registrySaysMissing = (error: unknown): boolean =>
  REGISTRY_SAYS_MISSING.test(
    error instanceof Error ? error.message : String(error),
  );

/**
 * What the Docker daemon knows of `image` (name:tag): present locally
 * (offline installs load images into the daemon) or, failing that, known to
 * its registry. The registry lookup goes through the daemon
 * (`GET /distribution/{name}/json`), so the daemon's proxy, mirror and
 * credentials apply and no image is pulled.
 *
 * An engine without that API (Podman answers 404 or 501) is not a daemon that
 * knows the registry: the image is then looked up on Docker Hub itself (a
 * manifest HEAD), when it is a Docker Hub image.
 *
 * - `found`: local, or the registry has it;
 * - `missing`: the registry answered that the tag does not exist;
 * - `unknown`: nobody could tell (daemon down, registry unreachable or
 *   refusing credentials, timeout, a non-Docker Hub image on Podman).
 */
export const dockerImageLookup: DockerImageLookup = async (
  image,
  { docker = getDocker(), timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) => {
  const isLocal = await withTimeout(
    Promise.resolve().then(() => docker.getImage(image).inspect()),
    timeoutMs,
  )
    .then(() => true)
    .catch(() => false);

  if (isLocal) {
    return 'found';
  }

  const registry = await withTimeout(
    Promise.resolve().then(() => docker.getImage(image).distribution()),
    timeoutMs,
  )
    .then((): ImageLookup | 'unavailable' => 'found')
    .catch((error: unknown): ImageLookup | 'unavailable' => {
      if (registrySaysMissing(error)) {
        return 'missing';
      }
      return isDistributionUnavailable(error) ? 'unavailable' : 'unknown';
    });

  if (registry !== 'unavailable') {
    return registry;
  }

  if (!isDockerHubImage(image)) {
    return 'unknown';
  }

  return dockerHubManifest(image, { timeoutMs })
    .then((manifest): ImageLookup => (manifest ? 'found' : 'missing'))
    .catch((): ImageLookup => 'unknown');
};

/**
 * Whether `image` can be used on this host (see `dockerImageLookup`). Any
 * answer but `found` means "does not exist": callers keep the image they have.
 */
const dockerImageExists: DockerImageExists = async (image, options) =>
  (await dockerImageLookup(image, options)) === 'found';

export default dockerImageExists;
