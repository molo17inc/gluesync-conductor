import { dirname, join } from 'node:path';

import { readComposeFile } from '../../composeFile/readComposeFile/readComposeFile';
import writeComposeFile from '../../composeFile/writeComposeFile/writeComposeFile';
import getRootPath from '../../getRootPath/getRootPath';
import waitForDockerPreflight from '../../dockerode/waitForDockerPreflight/waitForDockerPreflight';
import isTransientDockerConnError from '../../dockerode/isTransientDockerConnError/isTransientDockerConnError';
import createCoreHubProbe, {
  SILENT_CORE_HUB_NOTE,
} from '../../coreHubAnswer/coreHubAnswer';
import { CoreHubKeptError } from '../../coreHubAnswer/coreHubAnswer.errors';
import removeKey from '../../removeKey/removeKey';
import { RawComposeFile } from '../../../models/composeFile.model';
import { getLogger } from '../../../utils/logger';
import forceUpdateService from '../forceUpdateService/forceUpdateService';
import getService from '../getService/getService';
import removeService from '../removeService/removeService';
import restoreUpdateConfig from '../restoreUpdateConfig/restoreUpdateConfig';
import retryOnDockerOutage from '../retryOnDockerOutage/retryOnDockerOutage';
import rollbackService from '../rollbackService/rollbackService';
import scaleService from '../scaleService/scaleService';
import stackDeploy from '../stackDeploy/stackDeploy';
import stripImageDigest from '../stripImageDigest/stripImageDigest';
import swarmRestore from '../swarmRestore/swarmRestore';
import updateServiceImage from '../updateServiceImage/updateServiceImage';
import waitForServiceConverged from '../waitForServiceConverged/waitForServiceConverged';
import waitForServiceStopped from '../waitForServiceStopped/waitForServiceStopped';
import { ConvergeResult } from '../waitForServiceConverged/waitForServiceConverged.model';
import {
  CreateSwarmActions,
  SwarmContainerActions,
} from './createSwarmActions.model';

// The kits keep .env next to the stack file, in the root folder they mount
// (docs/swarm-mode.md). `docker stack deploy` does not read it by itself, and the
// Windows kit has it under C:\, so it is found from the stack file's path.
const stackEnvFile = (stackFile: string): string =>
  join(dirname(stackFile), '.env');

type Undone = 'by-swarm' | 'rolled-back' | 'kept';

const isNotFound = (error: unknown): boolean =>
  (error as { statusCode?: number })?.statusCode === 404;

const failIfNot = (result: ConvergeResult): void => {
  if (!result.ok) {
    throw new Error(result.reason);
  }
};

/**
 * Container actions on a Docker Swarm stack (docs/swarm-mode.md). A Conductor
 * service id is the swarm service `<namespace>_<id>`.
 */
const createSwarmActions: CreateSwarmActions = ({
  docker,
  orchestrator,
  filename,
}) => {
  const { namespace, selfService } = orchestrator;
  const logger = getLogger();
  const { hasRecovered } = swarmRestore(namespace);
  const fullName = (id: string): string => `${namespace}_${id}`;
  const isSelf = (id: string): boolean => id === selfService;

  // Every call that changes or reads a service goes through here: a Docker API
  // that drops meanwhile is waited for and the call made again
  const retried = <T>(what: string, call: () => Promise<T>): Promise<T> =>
    retryOnDockerOutage(docker, what, call);

  const serviceExists = async (name: string): Promise<boolean> => {
    try {
      await retried(`read ${name}`, () => getService(docker, name));

      return true;
    } catch (error) {
      if (isNotFound(error)) {
        return false;
      }

      throw error;
    }
  };

  const desiredReplicas = async (id: string): Promise<number> =>
    (await readComposeFile({ raw: true })).services?.[id]?.deploy?.replicas ??
    1;

  const imageInStackFile = async (id: string): Promise<string> => {
    const image = (await readComposeFile({ raw: true })).services?.[id]?.image;

    if (!image) {
      throw new Error(`Service ${id} has no image in the stack file`);
    }

    return image;
  };

  // The Conductor cannot wait for the replacement of its own task: the reply
  // goes out first, then the service is changed
  const afterReply = (what: string, change: () => Promise<unknown>): void => {
    setImmediate(() => {
      change().catch(error => {
        logger.error({ error }, `[swarm] ${what} of the conductor failed`);
      });
    });
  };

  const forceUpdateAndWait = async (id: string): Promise<void> => {
    await retried(`restart ${id}`, () =>
      forceUpdateService(docker, fullName(id)),
    );
    failIfNot(await waitForServiceConverged(docker, fullName(id)));
  };

  // Swarm rolls a failed update back by itself (FailureAction=rollback), and
  // after that its "previous" spec is the bad one: rolling back again would
  // put the bad version back. Only a stalled or timed out update needs it, and
  // not a Core Hub that has opened its database since: that is looked at on
  // every attempt, because a Docker that dropped may be back minutes later.
  const undoUpdate = async (
    id: string,
    previousImage: string,
  ): Promise<Undone> => {
    const { updateState } = await getService(docker, fullName(id));

    if (updateState?.startsWith('rollback')) {
      return 'by-swarm';
    }

    if (await hasRecovered(docker, id, previousImage)) {
      return 'kept';
    }

    await rollbackService(docker, fullName(id));

    return 'rolled-back';
  };

  // Resolves to how the rollback ended, for the reply; undefined when the
  // service stays on the new version
  const rollBackFailedUpdate = async (
    id: string,
    previousImage: string,
  ): Promise<string | undefined> => {
    try {
      const undone = await retried(`roll back ${id}`, () =>
        undoUpdate(id, previousImage),
      );

      if (undone === 'kept') {
        return undefined;
      }

      return undone === 'by-swarm'
        ? `Swarm rolled the service back to ${previousImage}.`
        : `Rolled the service back to ${previousImage}.`;
    } catch (error) {
      logger.error({ error, service: id }, '[swarm] rollback failed');

      // Left to the restore that runs once Docker answers again, which reports
      // how it ended
      if (isTransientDockerConnError(error)) {
        return `Docker was unavailable for the rollback to ${previousImage}.`;
      }

      return `Rollback to ${previousImage} failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  // Swarm rolls out any change of the spec, so a service that is already on
  // the image of the stack file must not be written at all (what `compose up`
  // does for an unchanged service)
  const imageOf = async (id: string): Promise<string> =>
    (await retried(`read ${id}`, () => getService(docker, fullName(id)))).image;

  const alreadyOn = async (id: string, image: string): Promise<boolean> =>
    (await imageOf(id)) === stripImageDigest(image);

  // The update is done and good: the service gets its own UpdateConfig back.
  // Not putting it back costs a needless rollout on the next stack deploy,
  // never the update itself.
  const restoreUpdateSettings = async (id: string): Promise<void> => {
    try {
      await retried(`restore update settings of ${id}`, () =>
        restoreUpdateConfig(docker, fullName(id)),
      );
    } catch (error) {
      logger.warn(
        { error, service: id },
        '[swarm] could not restore the update settings of the service',
      );
    }
  };

  const updateOtherService = async (id: string): Promise<string> => {
    const image = await imageInStackFile(id);
    // Read once, before the update: a retry after a dropped connection may
    // find the new image already in place
    const previousImage = await imageOf(id);

    if (previousImage === stripImageDigest(image)) {
      return `Service ${id} is already on ${image}.`;
    }

    await retried(`update ${id}`, () =>
      updateServiceImage(docker, fullName(id), image),
    );
    // By name: Swarm keeps the address of a service across its updates
    const ask = await createCoreHubProbe(id);
    const converged = await waitForServiceConverged(
      docker,
      fullName(id),
      ask && { probe: () => ask([id]) },
    );

    if (!converged.ok) {
      const rolledBack = converged.served
        ? undefined
        : await rollBackFailedUpdate(id, previousImage);

      if (rolledBack) {
        throw new Error(`${converged.reason}. ${rolledBack}`);
      }

      await restoreUpdateSettings(id);
      throw new CoreHubKeptError(converged.reason);
    }

    await restoreUpdateSettings(id);

    return `Agent ${id} updated and restarted.${
      converged.answer === 'silent' ? SILENT_CORE_HUB_NOTE : ''
    }`;
  };

  const restartService = async (id: string, label: string): Promise<string> => {
    if (isSelf(id)) {
      afterReply(label, () => forceUpdateService(docker, fullName(id)));

      return `Conductor ${id} restart initiated.`;
    }

    await forceUpdateAndWait(id);

    return `Service ${id} restarted.`;
  };

  const actions: SwarmContainerActions = {
    start: async id => {
      if (await serviceExists(fullName(id))) {
        const replicas = await desiredReplicas(id);
        await retried(`start ${id}`, () =>
          scaleService(docker, fullName(id), replicas),
        );
      } else {
        // First start of a service that was only written to the stack file
        await retried(`deploy ${id}`, () =>
          stackDeploy(
            namespace,
            getRootPath({ filename }),
            stackEnvFile(getRootPath({ filename })),
          ),
        );
      }

      failIfNot(await waitForServiceConverged(docker, fullName(id)));

      return `Service ${id} started.`;
    },
    stop: async id => {
      await retried(`stop ${id}`, () => scaleService(docker, fullName(id), 0));
      failIfNot(await waitForServiceStopped(docker, fullName(id)));

      return `Service ${id} stopped.`;
    },
    restart: id => restartService(id, 'restart'),
    kill: id => restartService(id, 'kill'),
    pull: id =>
      Promise.resolve(
        `Swarm pulls the image of ${id} when the service updates.`,
      ),
    remove: async id => {
      await retried(`remove ${id}`, () => removeService(docker, fullName(id)));

      return `Service ${id} removed.`;
    },
    undeploy: async id => {
      try {
        await retried(`remove ${id}`, () =>
          removeService(docker, fullName(id)),
        );
      } catch (error) {
        // Never started: only the stack file has it
        if (!isNotFound(error)) {
          throw error;
        }
      }

      const composeJson = await readComposeFile({ raw: true });

      if (!composeJson.services?.[id]) {
        return `Agent ${id} not found`;
      }

      const composeFile: RawComposeFile = {
        ...composeJson,
        services: removeKey(composeJson.services, id),
      };

      await writeComposeFile(composeFile);

      return `Agent ${id} undeployed successfully`;
    },
    update: async id => {
      // Nothing is touched while the Docker API is down: the update fails
      // early, with an error that says so
      await waitForDockerPreflight(docker);

      if (!isSelf(id)) {
        return updateOtherService(id);
      }

      const image = await imageInStackFile(id);

      if (await alreadyOn(id, image)) {
        return `Service ${id} is already on ${image}.`;
      }

      logger.info(
        { service: id, image },
        '[conductor-updater] running self update for conductor',
      );

      // Swarm replaces the task and goes back to the previous image on its own
      // if the new one fails: there is nothing left for this process to watch
      afterReply('self update', () =>
        retried(`update ${id}`, () =>
          updateServiceImage(docker, fullName(id), image),
        ),
      );

      return `Conductor ${id} updated and restarted.`;
    },
  };

  return actions;
};

export default createSwarmActions;
