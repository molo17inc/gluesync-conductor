import {
  ReleaseChannelChoice,
  ReleaseChannelSelection,
} from '../../../models/conductor.model';
import { ChannelForService, DowngradeAllowed } from './channelForService.model';

export const coreHubServiceName = (): string =>
  process.env.CORE_HUB_NAME || 'gluesync-core-hub';

export const toSelection = (
  choice: ReleaseChannelChoice,
): ReleaseChannelSelection =>
  typeof choice === 'string'
    ? { channel: choice, overrides: {}, allowDowngrade: [] }
    : choice;

/** The channel a component's version is read from. */
const channelForService: ChannelForService = (
  choice,
  serviceId,
  serviceType,
) => {
  const { channel, overrides } = toSelection(choice);
  const coreHub = coreHubServiceName();

  // Agents run Core Hub's version: they follow its channel, never their own
  if (serviceType === 'agent') {
    const followed = overrides[coreHub];
    return followed
      ? { channel: followed, source: 'core-hub' }
      : { channel, source: 'deployment' };
  }

  const own = overrides[serviceType === 'core-hub' ? coreHub : serviceId];

  return own
    ? { channel: own, source: 'override' }
    : { channel, source: 'deployment' };
};

/** Whether the caller accepted an older version for this component. */
export const downgradeAllowed: DowngradeAllowed = (
  choice,
  serviceId,
  serviceType,
) => {
  const { allowDowngrade } = toSelection(choice);
  const key =
    serviceType === 'agent' || serviceType === 'core-hub'
      ? coreHubServiceName()
      : serviceId;

  return allowDowngrade.includes(key) || allowDowngrade.includes(serviceId);
};

export default channelForService;
