import type Docker from 'dockerode';
import type { ReleaseChannelChoice } from '../../models/conductor.model';

export type CheckModuleUpdateResult = Readonly<{
  needsUpdate: boolean;
  id: string;
  availableVersion: string | null;
  // Why the service must not move to `availableVersion`: it is older than the
  // running one and the caller did not allow a downgrade, or (Swarm Conductor
  // only) it is not newer or the running one is a dev build. Then
  // `needsUpdate` is false.
  refusal?: string;
}>;

export type CheckModuleUpdateParams = Readonly<{
  composeJson: Readonly<Record<string, unknown>>;
  releaseChannel: ReleaseChannelChoice;
  serviceName: string;
}>;

export type CheckModuleUpdate = (
  docker: Readonly<Docker>,
  composeJson: Readonly<Record<string, unknown>>,
  releaseChannel: ReleaseChannelChoice,
  serviceName: string,
) => Promise<CheckModuleUpdateResult | null>;
