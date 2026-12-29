import editUpdateImagesInComposeFile from '../../../../helpers/editUpdatedImagesInComposeFile/editUpdateImagesInComposeFile';
import { enableUpdateMode } from '../../../../plugins/apiBlockerAsUpdating';
import rollbackServiceImages from '../../../../helpers/rollbackServiceImages/rollbackServiceImages';
import describeFailure from '../../../../helpers/describeFailure/describeFailure';
import { setUpdateStep } from '../../../../helpers/updateProgress/updateProgress';
import { UpdateConductorOnly } from './updateConductorOnly.model';

const updateConductorOnly: UpdateConductorOnly = async (
  action,
  conductorInfo,
  composeJson,
  { swarm = false } = {},
) => {
  const { id, availableVersion } = conductorInfo;

  if (!availableVersion) {
    throw new Error('No available version for conductor');
  }

  setUpdateStep('Updating');

  const conductorVersions = {
    agentVersion: null,
    modules: [{ id, version: availableVersion }],
  };

  await editUpdateImagesInComposeFile([id], composeJson, conductorVersions);

  const results = await Promise.allSettled([id].map(action));

  const allFulfilled = results.every(r => r.status === 'fulfilled');

  if (allFulfilled) {
    // Swarm replaces the task and rolls it back by itself: nothing to block
    // requests for nor to watch
    if (!swarm) {
      enableUpdateMode();
    }
    return { id, results };
  }

  // The pull failed: the conductor still runs its old image, so only the
  // compose file goes back (recreating would restart this very process).
  const previousImage = composeJson.services?.[id]?.image;
  const [outcome] = previousImage
    ? await rollbackServiceImages([{ id, image: previousImage }], {
        recreate: false,
      })
    : [];
  const restoredNote = (() => {
    if (!previousImage) {
      return '';
    }
    return outcome?.ok === false
      ? ` Compose file could not be put back on ${previousImage}: ${outcome.error}`
      : ` Compose file restored to ${previousImage}.`;
  })();
  return {
    id,
    results: results.map(r =>
      r.status === 'rejected'
        ? ({
            status: 'rejected',
            reason: {
              err: `${describeFailure(r.reason)}${restoredNote}`,
            },
          } as PromiseRejectedResult)
        : r,
    ),
  };
};

export default updateConductorOnly;
