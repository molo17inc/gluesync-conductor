import { RouteHandlerMethod } from 'fastify';

import { AgentInfoResponse } from '../../helpers/agentInfo/agentInfo.model';
import { ComponentUpdatePlan } from '../../helpers/releaseChannel/planComponentUpdate/planComponentUpdate.model';
import { RawComposeFile } from '../../models/composeFile.model';
import {
  ReleaseChannelOverrides,
  ReleaseChannelTypes,
} from '../../models/conductor.model';

export type UpdateChannelsComponent = ComponentUpdatePlan &
  Readonly<{
    type: string;
    // The catalog lookup failed (or the image is not published): no target
    catalogError?: string;
  }>;

export type UpdateChannelsView = Readonly<{
  // Core Hub's dev mode: overrides are only applied (and only editable) when on
  devMode: boolean;
  releaseChannel: ReleaseChannelTypes;
  overrides: ReleaseChannelOverrides;
  overridesApplied: boolean;
  components: ReadonlyArray<UpdateChannelsComponent>;
}>;

export type BuildUpdateChannelsViewLookups = Readonly<{
  serviceTypeOf: (id: string) => string | undefined;
  running: (id: string) => Promise<string | null>;
  catalog: (id: string) => Promise<Readonly<AgentInfoResponse>>;
}>;

export type BuildUpdateChannelsViewDeps = Readonly<{
  composeJson: Readonly<Partial<RawComposeFile>>;
  devMode: boolean;
  releaseChannel: ReleaseChannelTypes;
}> &
  BuildUpdateChannelsViewLookups;

export type UpdateChannelsQuery = Readonly<{ releaseChannel?: string }>;

export type PutUpdateChannelsBody = Readonly<{
  releaseChannel?: string;
  overrides: Readonly<Record<string, string | null>>;
}>;

export type GetUpdateChannelsHandler = RouteHandlerMethod<
  any,
  any,
  any,
  { Querystring: UpdateChannelsQuery }
>;

export type PutUpdateChannelsHandler = RouteHandlerMethod<
  any,
  any,
  any,
  { Body: PutUpdateChannelsBody }
>;
