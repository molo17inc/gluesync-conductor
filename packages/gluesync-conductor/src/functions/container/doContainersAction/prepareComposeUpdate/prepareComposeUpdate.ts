import canUpdateContainers from '../../../../helpers/canUpdateContainers/canUpdateContainers';
import fetchAllServicesInCompose from '../../../../helpers/fetchAllServicesInCompose/fetchAllServicesInCompose';
import editUpdateImagesInComposeFile from '../../../../helpers/editUpdatedImagesInComposeFile/editUpdateImagesInComposeFile';
import {
  LabelPrefix,
  RawComposeFile,
} from '../../../../models/composeFile.model';
import stackServiceType from '../../../../helpers/swarm/stackServiceType/stackServiceType';
import parseImage from '../../../../helpers/parseImage/parseImage';
import channelForService, {
  downgradeAllowed,
} from '../../../../helpers/releaseChannel/channelForService/channelForService';
import compareReleaseVersions from '../../../../helpers/releaseChannel/compareReleaseVersions/compareReleaseVersions';
import { downgradeRefusal } from '../../../../helpers/releaseChannel/planComponentUpdate/planComponentUpdate';
import { ReleaseChannelChoice } from '../../../../models/conductor.model';
import { PrepareComposeUpdate } from './prepareComposeUpdate.model';

type Skip = Readonly<{ id: string; reason: string }>;

/**
 * The services whose new version would be older than the one they run (the
 * compose file names the running tags: reconcileRunningImages ran first), and
 * that the caller did not allow to go back. Core Hub and the agents move
 * together, so when one of them is refused, all of them are: one agent that
 * runs a newer build than the target holds back Core Hub and every other
 * agent. Each of them gets its own ERROR item naming the refused service, the
 * rest of the update (the modules) goes on.
 */
const refusedDowngrades = (
  ids: readonly string[],
  composeJson: RawComposeFile,
  versions: Readonly<{
    agentVersion: string | null;
    modules: ReadonlyArray<Readonly<{ id: string; version: string | null }>>;
  }>,
  choice: ReleaseChannelChoice,
  swarm: boolean,
): ReadonlyArray<Skip> => {
  // Typed as editUpdateImagesInComposeFile types them: Core Hub and the agents
  // take `agentVersion`, the rest their own module version
  const runsCoreHubVersion = (id: string): boolean => {
    const service = composeJson.services?.[id];
    if (swarm) {
      return ['agent', 'core-hub'].includes(
        stackServiceType(id, service) ?? '',
      );
    }
    const labels: ReadonlyArray<string> = Array.isArray(service?.labels)
      ? service.labels
      : Object.entries(service?.labels || {}).map(([k, v]) => `${k}=${v}`);
    return (
      labels.includes(`${LabelPrefix.CONDUCTOR}.type=agent`) ||
      labels.includes(`${LabelPrefix.CONDUCTOR}.type=core-hub`)
    );
  };
  const isModule = (id: string): boolean => !runsCoreHubVersion(id);

  const refused = ids.flatMap((id): Skip[] => {
    const image = parseImage(composeJson.services?.[id]?.image);
    // `image:${TAG}` is the customer's: it is never rewritten
    if (image.interpolatedTag) {
      return [];
    }
    const type = isModule(id) ? undefined : 'core-hub';
    const target = isModule(id)
      ? (versions.modules.find(m => m.id === id)?.version ?? null)
      : versions.agentVersion;
    const running = image.tag.split('-')[0];

    return target &&
      compareReleaseVersions(running, target) === 'older' &&
      !downgradeAllowed(choice, id, type)
      ? [
          {
            id,
            reason: downgradeRefusal(
              id,
              channelForService(choice, id, type).channel,
              running,
              target,
            ),
          },
        ]
      : [];
  });

  const groupRefused = refused.find(r => !isModule(r.id));
  const followers: ReadonlyArray<Skip> = groupRefused
    ? ids
        .filter(id => !isModule(id) && !refused.some(r => r.id === id))
        .map(id => ({
          id,
          reason: `${id} runs Core Hub's version and is held back with ${groupRefused.id}, which is refused: ${groupRefused.reason}`,
        }))
    : [];

  return [...refused, ...followers];
};

const prepareComposeUpdate: PrepareComposeUpdate = async (
  composeJson,
  requestIds,
  releaseChannel,
  { swarm = false, beforeImagesChange } = {},
) => {
  const initialEffectiveIds: ReadonlyArray<string> =
    requestIds.length === 0
      ? fetchAllServicesInCompose(composeJson, true, true)
          .filter(id => id !== 'gluesync-conductor')
          .filter(id => {
            const service = composeJson.services?.[id];
            if (!service) {
              return false;
            }

            if (swarm) {
              return stackServiceType(id, service) !== undefined;
            }

            const labels: ReadonlyArray<string> = Array.isArray(service.labels)
              ? service.labels
              : Object.entries(service.labels || {}).map(
                  ([k, v]) => `${k}=${v}`,
                );

            return labels.some(label =>
              label.startsWith(`${LabelPrefix.CONDUCTOR}.type=`),
            );
          })
      : requestIds;

  const canUpdateResult = await canUpdateContainers(
    initialEffectiveIds,
    composeJson,
    releaseChannel,
    { swarm },
  );

  if (!canUpdateResult.success || !canUpdateResult.data) {
    throw new Error(canUpdateResult.message);
  }

  const invalidModuleIds = canUpdateResult.data.modules
    .filter(m => m.version === null)
    .map(m => m.id);

  const candidateIds = initialEffectiveIds.filter(
    id =>
      !invalidModuleIds.includes(id) &&
      !canUpdateResult.data?.skipped.some(s => s.id === id),
  );
  const skipped: ReadonlyArray<Skip> = [
    ...canUpdateResult.data.skipped,
    ...refusedDowngrades(
      candidateIds,
      composeJson,
      canUpdateResult.data,
      releaseChannel,
      swarm,
    ),
  ];
  const effectiveIds = candidateIds.filter(
    id => !skipped.some(s => s.id === id),
  );

  await beforeImagesChange?.(effectiveIds);

  await editUpdateImagesInComposeFile(
    effectiveIds,
    composeJson,
    canUpdateResult.data,
    { swarm },
  );

  return { effectiveIds, skipped };
};

export default prepareComposeUpdate;
