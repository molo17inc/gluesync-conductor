import type Docker from 'dockerode';
import { getDocker } from '../../utils/docker/getDocker';
import { canonicalImageName } from '../containerRuntime/canonicalImage';
import { withTimeout } from '../dockerImageLookup/dockerImageLookup';

export type ImageRunsHere = (
  image: string,
  options?: Readonly<{ docker?: Readonly<Docker>; timeoutMs?: number }>,
) => Promise<boolean>;

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Whether a container of `image` (the same name and tag, compared in one form
 * for Docker and Podman) is running on this host right now: proof that the
 * image runs on this CPU. Any error or a timeout is "no".
 */
const imageRunsHere: ImageRunsHere = async (
  image,
  { docker = getDocker(), timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) => {
  const wanted = canonicalImageName(image);

  return withTimeout(
    Promise.resolve().then(() =>
      docker.listContainers({ filters: { status: ['running'] } }),
    ),
    timeoutMs,
  )
    .then(containers =>
      containers.some(c => canonicalImageName(c.Image) === wanted),
    )
    .catch(() => false);
};

export default imageRunsHere;
