import getVersionByChannel from '../getVersionByChannel';
import channelForService, {
  downgradeAllowed,
} from '../channelForService/channelForService';
import compareReleaseVersions from '../compareReleaseVersions/compareReleaseVersions';
import { ReleaseChannelTypes } from '../../../models/conductor.model';
import { PlanComponentUpdate } from './planComponentUpdate.model';

export const downgradeRefusal = (
  id: string,
  channel: ReleaseChannelTypes,
  running: string,
  target: string,
): string =>
  `${id}: ${target} on the ${channel} channel is older than the running ${running}, a downgrade is only installed when asked for (allowDowngrade: ["${id}"])`;

/**
 * What an update would do to one component: which channel its version comes
 * from, what that channel offers and whether taking it is an update, nothing
 * to do, or a downgrade. A downgrade is never taken silently.
 */
const planComponentUpdate: PlanComponentUpdate = ({
  id,
  type,
  running,
  catalog,
  choice,
}) => {
  const { channel, source } = channelForService(choice, id, type);
  const runningVersion = running ? running.split('-')[0] : null;
  const target = catalog
    ? (getVersionByChannel(catalog, channel) ?? null)
    : null;
  const base = {
    id,
    channel,
    channelSource: source,
    running: runningVersion,
    target,
  };

  if (!target) {
    return { ...base, order: null, decision: 'not-offered' };
  }

  const order = compareReleaseVersions(runningVersion, target);

  if (order === 'same') {
    return { ...base, order, decision: 'current' };
  }

  if (order === 'older') {
    return downgradeAllowed(choice, id, type)
      ? { ...base, order, decision: 'downgrade' }
      : {
          ...base,
          order,
          decision: 'downgrade-blocked',
          reason: downgradeRefusal(id, channel, runningVersion ?? '', target),
        };
  }

  return { ...base, order, decision: 'update' };
};

export default planComponentUpdate;
