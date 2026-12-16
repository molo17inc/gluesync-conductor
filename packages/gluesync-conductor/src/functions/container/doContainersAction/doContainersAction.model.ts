import { RouteHandlerMethod } from 'fastify';

import { ErrorResponse, SuccessResponse } from '../../../models/common.model';
import {
  ContainerActions,
  ReleaseChannelTypes,
} from '../../../models/conductor.model';

export type DoContainersActionItem = Readonly<{
  id: string;
  status: 'OK' | 'ERROR';
  message: string;
  // Core Hub's item of an update: the pipelines put in maintenance mode
  // before its image changed, and those taken out of it afterwards
  pausedPipelines?: ReadonlyArray<string>;
  resumedPipelines?: ReadonlyArray<string>;
}>;

export type DoContainersActionSuccessResponse = Readonly<{
  pruneResult?: string;
  pruneError?: string;
  containers: ReadonlyArray<DoContainersActionItem>;
}>;

export type DoContainersActionBody = Readonly<{
  action: ContainerActions;
  ids: ReadonlyArray<string>;
  releaseChannel?: ReleaseChannelTypes;
  // Services that may move to an older version than the one they run (a
  // channel whose catalog row is behind). Without it a downgrade is refused.
  allowDowngrade?: ReadonlyArray<string>;
  // Update only: shortens the drain of the pipelines before Core Hub's image
  // changes (never past UPDATE_MAINTENANCE_DRAIN_TIMEOUT_SECONDS)
  drainTimeoutSeconds?: number;
  // Update only: a step of a disaster-recovery pair update cycle. Core Hub and
  // Chronos are then updated on a host whose Core Hub reports STANDBY.
  pairRunId?: string;
}>;

export type DoContainersActionResponse =
  | SuccessResponse<DoContainersActionSuccessResponse>
  | ErrorResponse;

export type DoContainersActionHandler = RouteHandlerMethod<
  any,
  any,
  any,
  {
    Body: DoContainersActionBody;
    Reply: DoContainersActionResponse;
  }
>;
