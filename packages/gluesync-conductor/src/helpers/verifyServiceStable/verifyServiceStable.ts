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

const describe = (o: Observation): string => {
  const health = o.health ? `/${o.health}` : '';
  return `${o.state}${health}, exit code ${o.exitCode}, restarts ${o.restartCount}`;
};

// Why the service has failed, whatever time is left. undefined while it has not.
const failureOf = (
  serviceId: string,
  o: Observation,
  baseline: number,
): string | undefined => {
  if (
    o.restartCount > baseline ||
    ['restarting', 'exited', 'dead'].includes(o.state)
  ) {
    return `${serviceId} is not staying up after the update (${describe(o)})`;
  }
  return o.health === 'unhealthy'
    ? `${serviceId} is unhealthy after the update (${describe(o)})`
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
 *   migration may take longer than that: it resolves with `silent`.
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
  const listen = async (o: Observation): Promise<boolean> => {
    const before = heard.answer();
    if (probe && o.state === 'running') {
      await heard.ask(() => probe(o.addresses));
    }
    return heard.answer() !== before;
  };

  const failed = async (o: Observation, reason: string): Promise<Error> =>
    probe && (await hadOpenedDatabase(docker.getContainer(o.containerId)))
      ? new CoreHubKeptError(reason)
      : new Error(reason);

  const outcome = (): VerifyOutcome => {
    const answer = heard.answer();
    return answer ? { answer } : {};
  };

  const poll = async (
    baseline: number | null,
    stableSince: number | null,
  ): Promise<VerifyOutcome> => {
    const elapsed = Date.now() - started;
    const o = await observeThroughOutage();

    if (!o) {
      throw new Error(`no container found for ${serviceId} after the update`);
    }
    const base = baseline ?? o.restartCount;
    const failure = failureOf(serviceId, o, base);
    if (failure) {
      throw await failed(o, failure);
    }
    const answered = await listen(o);

    const healthyEnough =
      o.state === 'running' && (!o.health || o.health === 'healthy');
    const stillSince = answered ? null : stableSince;
    const since = healthyEnough ? (stillSince ?? Date.now()) : null;
    const waitingForAnswer = heard.answer() === 'silent';
    if (since !== null && Date.now() - since >= windowMs && !waitingForAnswer) {
      logger.info(
        { service: serviceId, waitedMs: elapsed, ...outcome() },
        '[update-verify] service is up and stable',
      );
      return outcome();
    }
    if (elapsed >= maxWaitMs) {
      if (probe && o.state === 'running') {
        logger.warn(
          { service: serviceId, waitedMs: elapsed, ...outcome() },
          `[update-verify] the time is up with the service running but not ready (${describe(o)}): not rolled back, it may only be slow`,
        );
        return outcome();
      }
      throw new Error(
        `${serviceId} did not become ready within ${Math.round(maxWaitMs / 1000)}s after the update (${describe(o)})`,
      );
    }
    await sleep(pollMs);
    return poll(base, since);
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
