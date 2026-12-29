import type Docker from 'dockerode';

import { getLogger } from '../../../utils/logger';
import {
  createAnswerMemory,
  hadOpenedDatabase,
} from '../../coreHubAnswer/coreHubAnswer';
import {
  AnswerMemory,
  LogSource,
} from '../../coreHubAnswer/coreHubAnswer.model';
import describeFailure from '../../describeFailure/describeFailure';
import isTransientDockerConnError from '../../dockerode/isTransientDockerConnError/isTransientDockerConnError';
import waitForDockerOutage from '../../dockerode/waitForDockerOutage/waitForDockerOutage';
import getService from '../getService/getService';
import getServiceTasks from '../getServiceTasks/getServiceTasks';
import { SwarmService, SwarmTask } from '../swarm.model';
import {
  ConvergeResult,
  WaitForServiceConverged,
} from './waitForServiceConverged.model';

// Swarm gave up on the new version, or went back to the old one
const FAILED_UPDATE_STATES: ReadonlySet<string> = new Set([
  'rollback_started',
  'rollback_completed',
  'rollback_paused',
  'paused',
]);

const sleepMs = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });

const envMs = (name: string, fallbackSeconds: number): number => {
  const raw = Number(process.env[name]);
  return (Number.isFinite(raw) && raw >= 0 ? raw : fallbackSeconds) * 1000;
};

const isNotFound = (error: unknown): boolean =>
  (error as { statusCode?: number })?.statusCode === 404;

type Observation =
  | Readonly<{
      kind: 'seen';
      service: SwarmService;
      tasks: ReadonlyArray<SwarmTask>;
    }>
  | Readonly<{ kind: 'error'; error: unknown }>;

type Verdict =
  | Readonly<{ kind: 'converged' }>
  // pulling: a task of the current spec is still getting its image
  | Readonly<{ kind: 'pending'; detail: string; pulling: boolean }>
  | Readonly<{ kind: 'failed'; reason: string }>;

// Swarm pulls the image of a task while the task is `preparing`
const PULLING_STATE = 'preparing';

const judge = (
  fullName: string,
  service: SwarmService,
  tasks: ReadonlyArray<SwarmTask>,
): Verdict => {
  const state = service.updateState;

  if (state && FAILED_UPDATE_STATES.has(state)) {
    const message = service.updateMessage ? `: ${service.updateMessage}` : '';

    return {
      kind: 'failed',
      reason: `${fullName} update ${state}${message}`,
    };
  }

  const running = tasks.filter(task => task.state === 'running').length;
  // A global service runs wherever it is scheduled: every task must be up
  const expected = service.replicas ?? tasks.length;
  const forceUpdate = service.spec.TaskTemplate?.ForceUpdate ?? 0;
  // Right after an update call the status is still empty and the old tasks
  // still run: they do not count
  const isCurrent = (task: Readonly<SwarmTask>): boolean =>
    task.image === service.image && task.forceUpdate === forceUpdate;
  const onCurrentSpec = tasks.every(isCurrent);
  const pulling = tasks.some(
    task => isCurrent(task) && task.state === PULLING_STATE && !task.err,
  );
  const detail = `update ${state ?? 'none'}, ${running}/${expected} tasks running${
    pulling ? ', pulling the image' : ''
  }`;

  return (!state || state === 'completed') &&
    onCurrentSpec &&
    running === expected &&
    tasks.length === expected &&
    (service.replicas !== undefined || expected > 0)
    ? { kind: 'converged' }
    : { kind: 'pending', detail, pulling };
};

// The daemon can be briefly unreachable (a manager restarting): keep trying
const verdictOf = (fullName: string, observation: Observation): Verdict =>
  observation.kind === 'error'
    ? {
        kind: 'pending',
        detail: `Docker error: ${observation.error instanceof Error ? observation.error.message : String(observation.error)}`,
        pulling: false,
      }
    : judge(fullName, observation.service, observation.tasks);

type TimeSpent = Readonly<{
  // Since the wait started, pulls included
  elapsedMs: number;
  // Of which spent pulling the new image
  pulledMs: number;
  maxWaitMs: number;
  maxPullMs: number;
}>;

// Why the wait gives up now, if it does: the pull has its own limit, and the
// converge limit leaves out the time spent pulling
const timeLimitReason = (
  fullName: string,
  verdict: Verdict,
  { elapsedMs, pulledMs, maxWaitMs, maxPullMs }: TimeSpent,
): string | undefined => {
  const pulling = verdict.kind === 'pending' && verdict.pulling;

  if (pulling && pulledMs >= maxPullMs) {
    return `${fullName} image pull did not finish within ${Math.round(maxPullMs / 1000)}s`;
  }

  if (elapsedMs - pulledMs < maxWaitMs) {
    return undefined;
  }

  const state =
    verdict.kind === 'pending' ? verdict.detail : 'not stable long enough';

  return `${fullName} did not converge within ${Math.round(maxWaitMs / 1000)}s (${state})`;
};

// Failed tasks are replaced and no longer "should run", so ask for them to say why
const latestFailure = async (
  docker: Readonly<Docker>,
  fullName: string,
): Promise<string> => {
  try {
    const failed = (
      await getServiceTasks(docker, fullName, {
        includeStopped: true,
        resolveNodes: false,
      })
    ).find(task => task.err ?? ['failed', 'rejected'].includes(task.state));

    return failed
      ? ` (last task ${failed.state}: ${failed.err ?? failed.message ?? 'no message'})`
      : '';
  } catch {
    return '';
  }
};

// Not `complete`: a task that ends with 0 was asked to stop, by its Docker
// daemon on Windows, where a stop leaves no signal in the exit code
const CRASHED_TASK_STATES: ReadonlySet<string> = new Set([
  'failed',
  'rejected',
]);

// databaseOpen: the log of the ended task says that Core Hub had opened its
// database, though it never answered
type Crash = Readonly<{ reason: string; databaseOpen: boolean }>;

// How a container ends when its Docker daemon stops (SIGTERM, 143) or is found
// dead by the next one (255). Swarm calls that a failed task too. Core Hub ends
// with 1 on its own, 137 when it is killed for its memory. Swarm ends an
// unhealthy task with SIGTERM too, and says so after the code: that one failed.
const ENDED_BY_DAEMON = /non-zero exit \((143|255)\)(?!.*unhealthy)/;

const hasCrashed = (task: SwarmTask): boolean =>
  CRASHED_TASK_STATES.has(task.state) && !ENDED_BY_DAEMON.test(task.err ?? '');

type CrashWatch = (
  verdict: Verdict,
  observation: Observation,
) => Promise<Crash | undefined>;

// Swarm replaces a crashed task with a new one, which converges again: only the
// tasks that converged first tell that the version does not stay up. Resolves to
// why one of them ended, if one did. Tasks that ended without a crash (moved to
// another node, ended by a Docker daemon that stopped, or gone while Docker did
// not answer) are replaced by the ones that converge next.
const createCrashWatch = (
  docker: Readonly<Docker>,
  fullName: string,
): CrashWatch => {
  const first = new Map<'tasks', ReadonlyArray<string>>();

  return async (verdict, observation) => {
    if (observation.kind === 'error') {
      first.delete('tasks');

      return undefined;
    }

    const current = observation.tasks.map(task => task.taskId);
    const watched = first.get('tasks') ?? [];

    if (watched.length > 0 && watched.every(id => current.includes(id))) {
      return undefined;
    }

    // Docker not answering this one is left to the next look
    const all =
      watched.length === 0
        ? []
        : await getServiceTasks(docker, fullName, {
            includeStopped: true,
            resolveNodes: false,
          }).catch(() => undefined);
    const crashed = all?.find(
      task => watched.includes(task.taskId) && hasCrashed(task),
    );

    if (crashed) {
      return {
        reason: `${fullName} is not staying up after the update`,
        databaseOpen: await hadOpenedDatabase(
          // dockerode's types leave out the log of a task
          docker.getTask(crashed.taskId) as unknown as LogSource,
        ),
      };
    }

    if (all && verdict.kind === 'converged') {
      first.set('tasks', current);
    }

    return undefined;
  };
};

// What is known of Core Hub's answer when the wait ends well
const converged = (heard: AnswerMemory): ConvergeResult => {
  const answer = heard.answer();

  return { ok: true, ...(answer && { answer }) };
};

/**
 * "Converged" (docs/swarm-mode.md): the update status is `completed` or empty,
 * as many tasks run as the service wants, they come from the current spec, and
 * all that stays true for UPDATE_VERIFY_SECONDS within
 * UPDATE_VERIFY_MAX_WAIT_SECONDS. Rolled back or paused updates fail at once.
 *
 * Swarm pulls the new image while the task is starting, unlike `compose pull`
 * before `up`: the time spent pulling does not count against
 * UPDATE_VERIFY_MAX_WAIT_SECONDS, so a large image (a Windows one is gigabytes)
 * is not rolled back for being slow to download. UPDATE_PULL_MAX_WAIT_SECONDS
 * bounds the pull itself.
 *
 * With a `probe` (Core Hub) staying converged is not enough: a database
 * migration that fails takes Core Hub down only later. The wait goes on until
 * Core Hub answers, and for one more window after that. A task that ends
 * meanwhile is a failure (`served` when Core Hub had answered before, or its log
 * says that its database was open). Converged without an answer when the time is up
 * is not a failure: `answer` is then `silent`. Nor is a Docker that goes away for
 * good once it stayed converged for the window: rolling back would stop the
 * migration.
 */
const waitForServiceConverged: WaitForServiceConverged = async (
  docker,
  fullName,
  options,
) => {
  const windowMs = options?.windowMs ?? envMs('UPDATE_VERIFY_SECONDS', 20);
  const maxWaitMs =
    options?.maxWaitMs ?? envMs('UPDATE_VERIFY_MAX_WAIT_SECONDS', 180);
  const maxPullMs =
    options?.maxPullMs ?? envMs('UPDATE_PULL_MAX_WAIT_SECONDS', 1200);
  const pollMs = options?.pollMs ?? 2000;
  const sleep = options?.sleep ?? sleepMs;
  const now = options?.now ?? Date.now;
  const waitForDocker = options?.waitForDocker ?? waitForDockerOutage;
  const probe = options?.probe;
  const logger = getLogger();
  const started = now();
  const heard = createAnswerMemory();
  const crashOf = createCrashWatch(docker, fullName);

  const observe = async (): Promise<Observation> => {
    try {
      const [service, tasks] = await Promise.all([
        getService(docker, fullName),
        getServiceTasks(docker, fullName, { resolveNodes: false }),
      ]);

      return { kind: 'seen', service, tasks };
    } catch (error) {
      return { kind: 'error', error };
    }
  };

  // A Docker API that dropped says nothing about the service: wait for it
  // (CONDUCTOR_DOCKER_WAIT_MS) instead of judging the service meanwhile.
  // Resolves to why Docker did not come back, when it did not.
  const outageFailure = async (
    observation: Observation,
  ): Promise<string | undefined> => {
    if (
      observation.kind !== 'error' ||
      !isTransientDockerConnError(observation.error)
    ) {
      return undefined;
    }

    logger.warn(
      { service: fullName, error: describeFailure(observation.error) },
      '[swarm] Docker did not answer, waiting for it',
    );

    try {
      await waitForDocker(docker);

      return undefined;
    } catch (error) {
      return describeFailure(error);
    }
  };

  const fail = async (
    reason: string,
    databaseOpen = heard.answer() === 'serving',
  ): Promise<ConvergeResult> => ({
    ok: false,
    reason: `${reason}${await latestFailure(docker, fullName)}`,
    ...(databaseOpen && { served: true }),
  });

  // Core Hub only: up as far as is known, with nothing but its answer missing.
  // What Docker says after it stayed converged for the window (`stoodUp`), short
  // of a crash, is not about its version.
  const isUp = (stoodUp: boolean, verdict?: Verdict): boolean =>
    probe !== undefined &&
    (verdict?.kind === 'converged' ||
      (stoodUp && heard.answer() !== 'serving'));

  // Docker did not come back
  const dockerGone = async (
    reason: string,
    stoodUp: boolean,
    waitedMs: number,
  ): Promise<ConvergeResult> => {
    if (!isUp(stoodUp)) {
      return fail(`${fullName}: Docker is not reachable: ${reason}`);
    }

    logger.warn(
      { service: fullName, waitedMs, answer: heard.answer() },
      '[swarm] Docker went away with the service up for longer than the window: not rolled back',
    );

    return converged(heard);
  };

  // Swarm gave up. Once it rolls back, the service is no longer on the version
  // that answered.
  const failedUpdate = async (
    reason: string,
    observation: Observation,
  ): Promise<ConvergeResult> => {
    const rolledBack =
      observation.kind === 'seen' &&
      observation.service.updateState?.startsWith('rollback');
    const result = await fail(reason);

    return rolledBack && !result.ok
      ? { ok: false, reason: result.reason }
      : result;
  };

  // Core Hub only. `crash`: why it failed, if it did; `answered`: it said
  // something new, so the window starts over.
  const listen = async (
    verdict: Verdict,
    observation: Observation,
  ): Promise<Readonly<{ crash?: Crash; answered: boolean }>> => {
    if (!probe) {
      return { answered: false };
    }

    const before = heard.answer();
    const crash = await crashOf(verdict, observation);

    // A service stopped at zero replicas has nothing to ask
    if (
      !crash &&
      verdict.kind === 'converged' &&
      observation.kind === 'seen' &&
      observation.tasks.length > 0
    ) {
      await heard.ask(probe);
    }

    return { crash, answered: heard.answer() !== before };
  };

  // stableSince: converged since then; pulledMs: time spent pulling so far,
  // up to lastAt, the time of the previous look; stoodUp: it stayed converged for
  // the window once, and only Core Hub's answer is missing
  const poll = async (
    stableSince: number | null,
    pulledMs: number,
    lastAt: number,
    stoodUp = false,
  ): Promise<ConvergeResult> => {
    const observation = await observe();
    const at = now();

    if (observation.kind === 'error' && isNotFound(observation.error)) {
      return { ok: false, reason: `${fullName} does not exist` };
    }

    const down = await outageFailure(observation);

    if (down) {
      return dockerGone(down, stoodUp, at - started);
    }

    const verdict = verdictOf(fullName, observation);

    if (verdict.kind === 'failed') {
      return failedUpdate(verdict.reason, observation);
    }

    const { crash, answered } = await listen(verdict, observation);

    if (crash) {
      return fail(
        crash.reason,
        crash.databaseOpen || heard.answer() === 'serving',
      );
    }

    const stillSince = answered ? null : stableSince;
    const since = verdict.kind === 'converged' ? (stillSince ?? at) : null;
    const pulled =
      pulledMs +
      (verdict.kind === 'pending' && verdict.pulling ? at - lastAt : 0);

    const upForWindow = since !== null && at - since >= windowMs;

    if (upForWindow && heard.answer() !== 'silent') {
      logger.info(
        { service: fullName, waitedMs: at - started, answer: heard.answer() },
        '[swarm] service converged and is stable',
      );

      return converged(heard);
    }

    const timedOut = timeLimitReason(fullName, verdict, {
      elapsedMs: at - started,
      pulledMs: pulled,
      maxWaitMs,
      maxPullMs,
    });

    if (timedOut && isUp(stoodUp, verdict)) {
      logger.warn(
        { service: fullName, waitedMs: at - started, answer: heard.answer() },
        '[swarm] the time is up with the service still running: not rolled back',
      );

      return converged(heard);
    }

    if (timedOut) {
      return fail(timedOut);
    }

    await sleep(pollMs);

    return poll(since, pulled, at, stoodUp || upForWindow);
  };

  return poll(null, 0, started);
};

export default waitForServiceConverged;
