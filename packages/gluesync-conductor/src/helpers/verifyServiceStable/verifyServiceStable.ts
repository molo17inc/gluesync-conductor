import { LabelPrefix } from '../../models/composeFile.model';
import { getLogger } from '../../utils/logger';
import {
  containerAddresses,
  createAnswerMemory,
  hadOpenedDatabase,
} from '../coreHubAnswer/coreHubAnswer';
import { CoreHubKeptError } from '../coreHubAnswer/coreHubAnswer.errors';
import describeFailure from '../describeFailure/describeFailure';
import isTransientDockerConnError from '../dockerode/isTransientDockerConnError/isTransientDockerConnError';
import waitForDockerOutage from '../dockerode/waitForDockerOutage/waitForDockerOutage';
import {
  VerifyOutcome,
  VerifyServiceStable,
} from './verifyServiceStable.model';

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });

// A dropped Docker API is waited out this many times before the error stands.
const DOCKER_OUTAGES_TOLERATED = 3;

const envMs = (name: string, fallbackSeconds: number): number => {
  const raw = Number(process.env[name]);
  return (Number.isFinite(raw) && raw >= 0 ? raw : fallbackSeconds) * 1000;
};

type Observation = Readonly<{
  containerId: string;
  state: string;
  restartCount: number;
  health: string | null;
  exitCode: number;
  addresses: ReadonlyArray<string>;
}>;

const describe = (observation: Observation): string => {
  const health = observation.health ? `/${observation.health}` : '';
  return `${observation.state}${health}, exit code ${observation.exitCode}, restarts ${observation.restartCount}`;
};

// Why the service has failed, whatever time is left. undefined while it has not.
const failureOf = (
  serviceId: string,
  observation: Observation,
  baseline: number,
): string | undefined => {
  if (
    observation.restartCount > baseline ||
    ['restarting', 'exited', 'dead'].includes(observation.state)
  ) {
    return `${serviceId} is not staying up after the update (${describe(observation)})`;
  }
  return observation.health === 'unhealthy'
    ? `${serviceId} is unhealthy after the update (${describe(observation)})`
    : undefined;
};

/**
 * `docker compose up -d` succeeds as soon as the container is created, even if
 * the new image crashes a second later. This waits until the service's
 * container has stayed running (and healthy, when it has a healthcheck) for a
 * while, and throws with what went wrong otherwise.
 *
 * UPDATE_VERIFY_SECONDS (default 20, 0 disables) sets the window and
 * UPDATE_VERIFY_MAX_WAIT_SECONDS (default 180) bounds the wait for "healthy".
 * A Docker API that drops meanwhile is not the service's fault: the check
 * waits for Docker (CONDUCTOR_DOCKER_WAIT_MS) and goes on observing.
 *
 * With a `probe` (Core Hub, which has no healthcheck) staying up is not enough:
 * a database migration that fails takes Core Hub down only after the window. The
 * check goes on until Core Hub answers, and for one more window after that,
 * watching for a crash meanwhile:
 * - a crash before any answer is a failure like the others, to roll back,
 *   unless its log says that its database was already open;
 * - with the database open, by an answer or by the log, a failure throws
 *   CoreHubKeptError: the previous version cannot open a migrated database;
 * - still running without an answer when the time is up is not a failure, a
 *   migration may take longer than that: it resolves with `silent`. So does a
 *   Docker that goes away for good once it stayed up for the window, which says
 *   nothing about Core Hub either: rolling back would stop the migration.
 */
const verifyServiceStable: VerifyServiceStable = async (
  docker,
  serviceId,
  options,
) => {
  const windowMs = options?.windowMs ?? envMs('UPDATE_VERIFY_SECONDS', 20);
  if (windowMs === 0) {
    return {};
  }
  const maxWaitMs =
    options?.maxWaitMs ?? envMs('UPDATE_VERIFY_MAX_WAIT_SECONDS', 180);
  const pollMs = options?.pollMs ?? 2000;
  const probe = options?.probe;
  const logger = getLogger();
  const started = Date.now();

  const observe = async (): Promise<Observation | null> => {
    const list = await docker.listContainers({
      all: true,
      filters: { label: [`${LabelPrefix.COMPOSE}.service=${serviceId}`] },
    });
    const container = list.find(c => c.State === 'running') ?? list[0];
    if (!container) {
      return null;
    }
    const inspect = await docker.getContainer(container.Id).inspect();
    return {
      containerId: container.Id,
      state: inspect.State.Restarting ? 'restarting' : inspect.State.Status,
      restartCount: inspect.RestartCount,
      health: inspect.State.Health?.Status ?? null,
      exitCode: inspect.State.ExitCode,
      addresses: containerAddresses(inspect),
    };
  };

  // Docker dropping while the service is watched says nothing about the
  // service: wait for the API, then look again.
  const observeThroughOutage = async (
    outagesLeft: number = DOCKER_OUTAGES_TOLERATED,
  ): Promise<Observation | null> => {
    try {
      return await observe();
    } catch (error) {
      if (!isTransientDockerConnError(error) || outagesLeft <= 1) {
        throw error;
      }
      logger.warn(
        { service: serviceId, error },
        '[update-verify] Docker did not answer, waiting for it',
      );
      await waitForDockerOutage(docker);
      return observeThroughOutage(outagesLeft - 1);
    }
  };

  const heard = createAnswerMemory();
  // Resolves to true when Core Hub said something new: the window starts over
  const listen = async (observation: Observation): Promise<boolean> => {
    const before = heard.answer();
    if (probe && observation.state === 'running') {
      await heard.ask(() => probe(observation.addresses));
    }
    return heard.answer() !== before;
  };

  const failed = async (
    observation: Observation,
    reason: string,
  ): Promise<Error> =>
    probe &&
    (await hadOpenedDatabase(docker.getContainer(observation.containerId)))
      ? new CoreHubKeptError(reason)
      : new Error(reason);

  const outcome = (): VerifyOutcome => {
    const answer = heard.answer();
    return answer ? { answer } : {};
  };

  const poll = async (
    baseline: number | null,
    stableSince: number | null,
    // It stayed up for the window once: only the answer is missing
    stoodUp = false,
  ): Promise<VerifyOutcome> => {
    const elapsed = Date.now() - started;
    const observation = await observeThroughOutage().catch((error: unknown) => {
      if (
        stoodUp &&
        heard.answer() !== 'serving' &&
        isTransientDockerConnError(error)
      ) {
        return error as Error;
      }
      throw error;
    });

    if (observation instanceof Error) {
      logger.warn(
        {
          service: serviceId,
          waitedMs: elapsed,
          ...outcome(),
          error: observation,
        },
        '[update-verify] Docker went away with the service up for longer than the window: not rolled back',
      );
      return outcome();
    }

    if (!observation) {
      throw new Error(`no container found for ${serviceId} after the update`);
    }
    const base = baseline ?? observation.restartCount;
    const failure = failureOf(serviceId, observation, base);
    if (failure) {
      throw await failed(observation, failure);
    }
    const answered = await listen(observation);

    const healthyEnough =
      observation.state === 'running' &&
      (!observation.health || observation.health === 'healthy');
    const stillSince = answered ? null : stableSince;
    const since = healthyEnough ? (stillSince ?? Date.now()) : null;
    const waitingForAnswer = heard.answer() === 'silent';
    const upForWindow = since !== null && Date.now() - since >= windowMs;
    if (upForWindow && !waitingForAnswer) {
      logger.info(
        { service: serviceId, waitedMs: elapsed, ...outcome() },
        '[update-verify] service is up and stable',
      );
      return outcome();
    }
    if (elapsed >= maxWaitMs) {
      if (probe && observation.state === 'running') {
        logger.warn(
          { service: serviceId, waitedMs: elapsed, ...outcome() },
          `[update-verify] the time is up with the service still running (${describe(observation)}): not rolled back`,
        );
        return outcome();
      }
      throw new Error(
        `${serviceId} did not become ready within ${Math.round(maxWaitMs / 1000)}s after the update (${describe(observation)})`,
      );
    }
    await sleep(pollMs);
    return poll(base, since, stoodUp || upForWindow);
  };

  try {
    return await poll(null, null);
  } catch (error) {
    if (heard.answer() === 'serving' && !(error instanceof CoreHubKeptError)) {
      throw new CoreHubKeptError(describeFailure(error));
    }
    throw error;
  }
};

export default verifyServiceStable;
