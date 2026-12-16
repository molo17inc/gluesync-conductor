import type Docker from 'dockerode';
import { RawComposeFile } from '../../models/composeFile.model';

/**
 * What the post-update prune removes, from `UPDATE_IMAGE_PRUNE`:
 * - `stack` (default): older versions of the images of the services in the
 *   compose file, and nothing else on the host;
 * - `all`: every image no container uses (`docker image prune -a`), the
 *   behaviour before this change (Conductor 0.14.8);
 * - `off`: nothing.
 */
export type ImagePruneMode = 'stack' | 'all' | 'off';

/** The prune's part of the update reply. A failure never fails the update. */
export type PruneOutcome = Readonly<{
  pruneResult?: string;
  pruneError?: string;
}>;

export type PruneDocker = Pick<
  Docker,
  'listImages' | 'listContainers' | 'getImage' | 'pruneImages'
>;

export type PruneStackImages = (
  docker: Readonly<PruneDocker>,
  compose: Readonly<RawComposeFile>,
  // Image ids the stack's containers ran before the update (stackImageIds)
  ranBefore?: ReadonlySet<string>,
) => Promise<PruneOutcome>;

/** One image the stack prune removes, and the references it is removed by. */
export type PrunableImage = Readonly<{
  id: string;
  // Each tag is untagged in turn, the last one deletes the image; an untagged
  // image is removed by its id
  references: ReadonlyArray<string>;
  // Bytes no other image shares, as Docker reports them
  uniqueBytes: number;
}>;
