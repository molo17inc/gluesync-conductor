import type Docker from 'dockerode';
import type { Fingerprints } from '../serviceContainers/serviceContainers.model';

// Resolves to the reason Core Hub's update failed with: `reason` as it is, or a
// CoreHubKeptError when it must not be rolled back any more
export type KeepRecoveredCoreHub = (
  docker: Readonly<Docker>,
  serviceId: string,
  reason: unknown,
  // The containers before the update
  before: Fingerprints | undefined,
) => Promise<unknown>;
