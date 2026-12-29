import { AgentInfoResponse } from '../../agentInfo/agentInfo.model';
import {
  ReleaseChannelChoice,
  ReleaseChannelTypes,
} from '../../../models/conductor.model';
import { ChannelSource } from '../channelForService/channelForService.model';
import { ReleaseVersionOrder } from '../compareReleaseVersions/compareReleaseVersions.model';

/**
 * - `update`: the channel offers a newer version (or one whose order cannot be
 *   told, see `order`);
 * - `current`: the channel offers the running version;
 * - `downgrade-blocked`: the channel offers an older version, not taken unless
 *   the caller lists the service in `allowDowngrade`;
 * - `downgrade`: an older version the caller explicitly accepted;
 * - `not-offered`: the channel has no version of this component.
 */
export type ComponentUpdateDecision =
  | 'update'
  | 'current'
  | 'downgrade-blocked'
  | 'downgrade'
  | 'not-offered';

export type ComponentUpdatePlan = Readonly<{
  id: string;
  channel: ReleaseChannelTypes;
  channelSource: ChannelSource;
  running: string | null;
  target: string | null;
  order: ReleaseVersionOrder | null;
  decision: ComponentUpdateDecision;
  reason?: string;
}>;

export type PlanComponentUpdateInput = Readonly<{
  id: string;
  /** A `ConductorServiceTypes` value as the label or the image gives it, or any other text. */
  type?: string;
  running: string | null | undefined;
  catalog: Readonly<AgentInfoResponse> | null | undefined;
  choice: ReleaseChannelChoice;
}>;

export type PlanComponentUpdate = (
  input: PlanComponentUpdateInput,
) => ComponentUpdatePlan;
