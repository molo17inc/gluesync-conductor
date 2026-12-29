import { RawComposeFile } from '../../../models/composeFile.model';
import {
  ReleaseChannelSelection,
  ReleaseChannelTypes,
} from '../../../models/conductor.model';
import { readChannelOverrides } from '../channelOverrides/channelOverrides';

export type ResolvedUpdateChannels = Readonly<{
  selection: ReleaseChannelSelection;
  // Overrides are saved but dev mode is off: they were left out
  overridesIgnored: boolean;
}>;

/**
 * The channels an update or a version check uses: the deployment's channel,
 * plus the per-component overrides saved in the compose file when Core Hub's
 * dev mode is on. Dev mode is only asked about when there are overrides.
 */
const resolveUpdateChannels = async (
  channel: ReleaseChannelTypes,
  composeJson: Readonly<Partial<RawComposeFile>>,
  devModeOn: () => Promise<boolean>,
  allowDowngrade: ReadonlyArray<string> = [],
): Promise<ResolvedUpdateChannels> => {
  const saved = readChannelOverrides(composeJson);
  const hasOverrides = Object.keys(saved).length > 0;
  const useOverrides = hasOverrides && (await devModeOn());

  return {
    selection: {
      channel,
      overrides: useOverrides ? saved : {},
      allowDowngrade,
    },
    overridesIgnored: hasOverrides && !useOverrides,
  };
};

export default resolveUpdateChannels;
