import { getLogger } from '../../utils/logger';
import createCoreHubProbe, {
  containerAddresses,
  hadOpenedDatabase,
} from '../coreHubAnswer/coreHubAnswer';
import { CoreHubKeptError } from '../coreHubAnswer/coreHubAnswer.errors';
import describeFailure from '../describeFailure/describeFailure';
import {
  fingerprintServices,
  runningContainerOf,
} from '../serviceContainers/serviceContainers';
import { KeepRecoveredCoreHub } from './keepRecoveredCoreHub.model';

const LOG = '[update-verify]';

/**
 * The rollback of a crashed Core Hub waits for the other services of the update,
 * for minutes when one of them is still pulling. Docker started Core Hub again
 * meanwhile, and that start may have worked: its database is then migrated, and
 * the rollback would be a downgrade. This looks again right before it.
 *
 * Only for a Core Hub the update recreated: after a failed pull the previous
 * version still runs, and answers. Never throws: what cannot be checked keeps
 * the reason it was given.
 */
const keepRecoveredCoreHub: KeepRecoveredCoreHub = async (
  docker,
  serviceId,
  reason,
  before,
) => {
  if (!before || reason instanceof CoreHubKeptError) {
    return reason;
  }

  try {
    const probe = await createCoreHubProbe(serviceId);
    const now = await fingerprintServices(docker, [serviceId]);

    if (!probe || now[serviceId] === before[serviceId]) {
      return reason;
    }

    const container = await runningContainerOf(docker, serviceId);

    if (!container) {
      return reason;
    }

    const kept =
      (await probe(containerAddresses(await container.inspect()))) ===
        'serving' || (await hadOpenedDatabase(container));

    if (!kept) {
      return reason;
    }

    getLogger().warn(
      { service: serviceId, error: describeFailure(reason) },
      `${LOG} Core Hub crashed after its update but opened its database since: not rolled back`,
    );

    return new CoreHubKeptError(describeFailure(reason));
  } catch (error) {
    getLogger().warn(
      { service: serviceId, error: describeFailure(error) },
      `${LOG} could not look at Core Hub again before its rollback`,
    );

    return reason;
  }
};

export default keepRecoveredCoreHub;
