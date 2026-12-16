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
 * for Docker and Podman, also when the tag has moved since it started) is
 * running on this host right now: proof that the image runs on this CPU. Any
 * error or a timeout, the whole check within `timeoutMs`, is "no".
 */
const imageRunsHere: ImageRunsHere = async (
  image,
  { docker = getDocker(), timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) => {
  const wanted = canonicalImageName(image);

  // A container whose tag moved after it started is listed by image ID: the
  // name it was created with is in its own config
  const createdWith = async (
    container: Readonly<Docker.ContainerInfo>,
  ): Promise<string> =>
    container.Image.startsWith('sha256:')
      ? ((await docker.getContainer(container.Id).inspect()).Config?.Image ??
        container.Image)
      : container.Image;

  const runs = async (): Promise<boolean> => {
    const containers = await docker.listContainers({
      filters: { status: ['running'] },
    });
    const names = await Promise.all(containers.map(createdWith));
    return names.some(name => canonicalImageName(name) === wanted);
  };

  return withTimeout(Promise.resolve().then(runs), timeoutMs).catch(
    () => false,
  );
};

export default imageRunsHere;
