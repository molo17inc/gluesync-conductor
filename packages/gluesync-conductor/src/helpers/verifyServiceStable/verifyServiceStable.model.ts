import type Docker from 'dockerode';

import type {
  CoreHubAnswer,
  CoreHubProbe,
} from '../coreHubAnswer/coreHubAnswer.model';

// eslint-disable-next-line functional/no-mixed-types -- the limits and the probe of one check
export type VerifyServiceStableOptions = Readonly<{
  // How long the container must stay up without restarting.
  windowMs?: number;
  // How long to wait for a container with a healthcheck to report healthy.
  maxWaitMs?: number;
  pollMs?: number;
  // Core Hub only: asked at each look until it says `serving`. Core Hub is good
  // once it answered, on top of having stayed up.
  probe?: CoreHubProbe;
}>;

export type VerifyOutcome = Readonly<{
  // What the probe last heard; `silent` is a Core Hub that runs without having
  // answered when maxWaitMs ended
  answer?: CoreHubAnswer;
}>;

export type VerifyServiceStable = (
  docker: Readonly<Docker>,
  serviceId: string,
  options?: VerifyServiceStableOptions,
) => Promise<VerifyOutcome>;
