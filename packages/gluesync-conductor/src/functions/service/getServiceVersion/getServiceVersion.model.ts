import { RouteHandlerMethod } from 'fastify';
import { ErrorResponse, SuccessResponse } from '../../../models/common.model';
import { ReleaseChannelTypes } from '../../../models/conductor.model';
import { ChangelogResponse } from '../../../helpers/fetchChangelogInfo/fetchChangelogInfo.model';

export type GetServiceVersionSuccessResponse = Readonly<{
  currentVersion?: Readonly<string>;
  latestVersionAlpha?: Readonly<string>;
  latestVersionBeta?: Readonly<string>;
  latestVersionGA?: Readonly<string>;
  // The channel this service's version comes from: the deployment's, or its
  // own override while Core Hub's dev mode is on (agents follow Core Hub)
  releaseChannel?: ReleaseChannelTypes;
  channelSource?: 'deployment' | 'override' | 'core-hub';
  // The channel offers an older version than the running one: not offered as
  // an update, only installed with allowDowngrade
  downgrade?: Readonly<{
    version: string;
    channel: ReleaseChannelTypes;
    reason?: string;
  }>;
  mandatoryUpdate: boolean;
  servicesToUpdate: ReadonlyArray<string>;
  // Disaster recovery is enabled on this Core Hub: Core Hub and Chronos are
  // updated with Gluesync Control, never from here. `reason` says why.
  updateBlocked: boolean;
  reason?: string;
  changelogData?: Omit<ChangelogResponse, 'id'>;
}>;

export type GetServiceVersionParams = Readonly<{
  id: Readonly<string>;
  releaseChannel?: Readonly<ReleaseChannelTypes>;
}>;

export type GetServiceVersionResponse =
  | SuccessResponse<GetServiceVersionSuccessResponse>
  | ErrorResponse;

export type GetServiceVersionHandler = RouteHandlerMethod<
  any,
  any,
  any,
  {
    Params: GetServiceVersionParams;
    Reply: GetServiceVersionResponse;
  }
>;
