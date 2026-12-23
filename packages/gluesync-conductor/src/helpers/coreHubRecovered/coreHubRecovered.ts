import { LabelPrefix } from '../../models/composeFile.model';
import { getLogger } from '../../utils/logger';
import { isSameImage } from '../containerRuntime/canonicalImage';
import createCoreHubProbe, {
  containerAddresses,
  hadOpenedDatabase,
} from '../coreHubAnswer/coreHubAnswer';
import describeFailure from '../describeFailure/describeFailure';
import {
  FindNewContainer,
  HasCoreHubRecovered,
} from './coreHubRecovered.model';

const LOG = '[update-verify]';

/**
 * Whether a Core Hub whose update failed has opened its database on the new
 * version since. Its rollback waits for the other services of the update and for
 * Docker, for minutes, and Docker starts Core Hub again meanwhile: that start may
 * have worked, and rolling back would be a downgrade. Asked right before the
 * rollback, with Docker answering.
 *
 * false for any other service, with UPDATE_VERIFY_CORE_HUB_ANSWER=false, and
 * when it cannot be told.
 */
export const hasCoreHubRecovered: HasCoreHubRecovered = async (
  serviceId,
  findNew,
) => {
  try {
    const probe = await createCoreHubProbe(serviceId);
    const coreHub = probe && (await findNew());

    if (!probe || !coreHub) {
      return false;
    }

    const recovered =
      (await probe(coreHub.addresses)) === 'serving' ||
      (coreHub.log !== undefined && (await hadOpenedDatabase(coreHub.log)));

    if (recovered) {
      getLogger().warn(
        { service: serviceId },
        `${LOG} Core Hub failed its update but has opened its database since: not rolled back`,
      );
    }

    return recovered;
  } catch (error) {
    getLogger().warn(
      { service: serviceId, error: describeFailure(error) },
      `${LOG} could not look at Core Hub again before its rollback`,
    );

    return false;
  }
};

/**
 * The container the update created. A recreate that stopped half-way leaves the
 * previous one running next to it, and that one answers too: it is told apart by
 * its id, or by its image when the containers were not read before the update.
 */
export const findNewContainer: FindNewContainer = async (
  docker,
  serviceId,
  previousImage,
  before,
) => {
  const list = await docker.listContainers({
    all: true,
    filters: { label: [`${LabelPrefix.COMPOSE}.service=${serviceId}`] },
  });
  const known = before?.[serviceId];
  // An image with a variable in it ("${REGISTRY}/x:1") cannot be compared
  const comparable = !previousImage.includes('$');
  const newestFirst = [...list].sort((a, b) => b.Created - a.Created);
  const inspects = await Promise.all(
    newestFirst.map(c => docker.getContainer(c.Id).inspect()),
  );
  const created = inspects.find(c =>
    known === undefined
      ? comparable && !isSameImage(c.Config.Image, previousImage)
      : !known.includes(c.Id),
  );

  return (
    created && {
      addresses: created.State.Running ? containerAddresses(created) : [],
      log: docker.getContainer(created.Id),
    }
  );
};
