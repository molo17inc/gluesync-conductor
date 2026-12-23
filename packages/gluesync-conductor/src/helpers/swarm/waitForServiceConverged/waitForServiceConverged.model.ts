import type Docker from 'dockerode';

import type { CoreHubAnswer } from '../../coreHubAnswer/coreHubAnswer.model';

// Data plus the clock and the sleep the specs replace
// eslint-disable-next-line functional/no-mixed-types
export type WaitForServiceConvergedOptions = Readonly<{
  // How long the service has to stay converged (UPDATE_VERIFY_SECONDS, 20s)
  windowMs?: number;
  // Give up after this long (UPDATE_VERIFY_MAX_WAIT_SECONDS, 180s)
  maxWaitMs?: number;
  // Longest image pull, not counted in maxWaitMs (UPDATE_PULL_MAX_WAIT_SECONDS, 1200s)
  maxPullMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  // Waits for a Docker API that dropped (default: waitForDockerOutage)
  waitForDocker?: (docker: Readonly<Docker>) => Promise<void>;
  // Core Hub only: asked while the service is converged, until it says
  // `serving`. The service is good once it answered, on top of having stayed
  // converged.
  probe?: () => Promise<CoreHubAnswer>;
}>;

export type ConvergeResult =
  // answer: what the probe last heard; `silent` is a Core Hub that runs without
  // having answered when the time was up
  | Readonly<{ ok: true; answer?: CoreHubAnswer }>
  // served: Core Hub answered on the new version before it failed, and Swarm did
  // not roll it back: its database is migrated, it must not be rolled back
  | Readonly<{ ok: false; reason: string; served?: true }>;

export type WaitForServiceConverged = (
  docker: Readonly<Docker>,
  fullName: string,
  options?: WaitForServiceConvergedOptions,
) => Promise<ConvergeResult>;
