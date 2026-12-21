import { posix, win32 } from 'node:path';
import type Docker from 'dockerode';

import { getLogger } from '../../utils/logger';
import stripTrailingSlashes from '../../utils/stripTrailingSlashes';
import { isHelperKitDir } from '../autoReboot/windowsHelper';
import { KIT_DIR_IN_CONTAINER } from '../containerRuntime/composeEnv';
import isTransientDockerConnError from '../dockerode/isTransientDockerConnError/isTransientDockerConnError';
import { inspectSelf } from '../orchestrator/getOrchestrator/getOrchestrator';
import {
  ResolveOutcome,
  StartupRetryOptions,
} from './resolveHostBasePath.model';

// Compose sets it, on every container, to the project directory on the host
const WORKING_DIR_LABEL = 'com.docker.compose.project.working_dir';

// One inspect of this container before the server listens: startup must not
// wait longer on a daemon that accepts the connection and never answers
export const STARTUP_INSPECT_TIMEOUT_MS = 3000;

// Once the server listens, a slow daemon gets more time: an operation that
// waits for this would otherwise be refused on a host that is only loaded
const INSPECT_TIMEOUT_MS = 10_000;

// How long, after startup, the resolve is tried again while Docker does not
// answer: the same bound as the wait for the orchestrator mode
const STARTUP_RETRY_MAX_WAIT_MS = 60_000;
const STARTUP_RETRY_INTERVAL_MS = 2000;

// A refused or reset connection, or no answer before the timeout: Docker may
// answer later. Anything else is Docker's answer
const isDockerNotAnswering = (error: unknown): boolean =>
  isTransientDockerConnError(error) ||
  (error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError'));

const WINDOWS_KIT_DIR_IN_CONTAINER = String.raw`C:\opt\gluesync-conductor\root-folder`;

// Both forms count, whatever the platform node runs on: a Windows host path is
// absolute even when the Conductor itself uses posix path semantics
const isAbsoluteHostPath = (value: string): boolean =>
  posix.isAbsolute(value) || win32.isAbsolute(value);

const normalizeForCompare = (value: string): string =>
  stripTrailingSlashes(value.replaceAll('\\', '/')).toLowerCase();

const isKitDir = (destination: string): boolean =>
  [KIT_DIR_IN_CONTAINER, WINDOWS_KIT_DIR_IN_CONTAINER]
    .map(normalizeForCompare)
    .includes(normalizeForCompare(destination));

const hostPathFromInspect = (
  inspect: Readonly<Docker.ContainerInspectInfo>,
): string | undefined => {
  const label = inspect.Config?.Labels?.[WORKING_DIR_LABEL]?.trim();

  if (label && isAbsoluteHostPath(label)) {
    return label;
  }

  const source = inspect.Mounts?.find(
    mount => mount.Destination && isKitDir(mount.Destination),
  )?.Source?.trim();

  return source && isAbsoluteHostPath(source) ? source : undefined;
};

/**
 * BASE_PATH is the `--project-directory` of every compose command and helper
 * container the Conductor runs against the host. A kit started by hand has
 * `BASE_PATH=.`, which the daemon resolves against the Conductor's own cwd:
 * the bind sources do not exist on the host. This replaces anything that is not
 * an absolute host path with the project directory Docker recorded on this very
 * container. So does the helper's own mount point (`C:/update_context`), which
 * an older Restart all leaked into the recreated Conductor. Any other absolute
 * BASE_PATH is never touched, and it never throws. It answers
 * `docker-unavailable` when Docker did not answer (a connection error or the
 * timeout), so the caller can try again; any other answer is final, an error
 * from Docker included, which is logged once.
 */
const resolveHostBasePath = async (
  docker: Readonly<Docker>,
  {
    logFailure = true,
    timeoutMs = INSPECT_TIMEOUT_MS,
  }: Readonly<{ logFailure?: boolean; timeoutMs?: number }> = {},
): Promise<ResolveOutcome> => {
  const current = process.env.BASE_PATH?.trim() ?? '';

  // C:/update_context is absolute but only exists inside a Windows helper
  // container: an older Restart all left it as this Conductor's BASE_PATH
  const helperInternal = isHelperKitDir(current);

  if (current && isAbsoluteHostPath(current) && !helperInternal) {
    return 'settled';
  }

  const logger = getLogger();

  try {
    const inspect = await inspectSelf(docker, { timeoutMs });
    const resolved = inspect && hostPathFromInspect(inspect);

    if (resolved) {
      // eslint-disable-next-line functional/immutable-data
      process.env.BASE_PATH = resolved;
      logger.info(
        `[base-path] BASE_PATH "${current}" is not ${helperInternal ? 'a host path (it is the update helper mount point)' : 'an absolute host path'}; using ${resolved} from the conductor container`,
      );
    } else {
      logger.warn(
        `[base-path] BASE_PATH "${current}" is not ${helperInternal ? 'a host path (it is the update helper mount point)' : 'an absolute host path'} and the host project directory could not be found on the conductor container: relative binds may not resolve`,
      );
    }

    return 'settled';
  } catch (error) {
    if (!isDockerNotAnswering(error)) {
      logger.warn(
        { error },
        `[base-path] Docker refused to inspect the conductor container; BASE_PATH stays "${current}": relative binds may not resolve`,
      );

      return 'settled';
    }

    if (logFailure) {
      logger.warn(
        { error },
        '[base-path] could not inspect the conductor container to resolve BASE_PATH; trying again once Docker answers',
      );
    }

    return 'docker-unavailable';
  }
};

// The outcome once final, and the attempt in flight: every caller shares them,
// so concurrent operations run one inspect and a final answer is never asked
// again. Map cells: the state has to change and outlive each call
const settledOutcome = new Map<'outcome', ResolveOutcome>();
const attemptInFlight = new Map<'attempt', Promise<ResolveOutcome>>();

/**
 * What every reader of BASE_PATH awaits before it acts: resolves it once
 * Docker answers (see resolveHostBasePath), then answers from memory. While
 * Docker does not answer it answers `docker-unavailable`, and the next call
 * tries again; callers at the same time share one inspect. It never rejects.
 */
export const ensureHostBasePath = (
  docker: Readonly<Docker>,
  {
    logFailure = false,
    timeoutMs = INSPECT_TIMEOUT_MS,
  }: Readonly<{ logFailure?: boolean; timeoutMs?: number }> = {},
): Promise<ResolveOutcome> => {
  const known = settledOutcome.get('outcome') ?? attemptInFlight.get('attempt');

  if (known) {
    return Promise.resolve(known);
  }

  const attempt = resolveHostBasePath(docker, { logFailure, timeoutMs }).then(
    outcome => {
      attemptInFlight.delete('attempt');

      if (outcome === 'settled') {
        settledOutcome.set('outcome', outcome);
      }

      return outcome;
    },
  );

  attemptInFlight.set('attempt', attempt);

  return attempt;
};

const sleepMs = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });

/**
 * Resolves BASE_PATH once before the server listens, bounded by one inspect
 * timeout. When Docker does not answer yet (it can still be starting, and the
 * Docker plugin starts the server without it), it keeps trying in the
 * background for at most STARTUP_RETRY_MAX_WAIT_MS: `settled` resolves when
 * BASE_PATH is final or the bound is reached, for a caller that has to know
 * (the specs; startup does not wait for it). It never rejects. Every reader of
 * BASE_PATH resolves it again first (ensureHostBasePath), past the bound too.
 */
export const resolveHostBasePathAtStartup = async (
  docker: Readonly<Docker>,
  {
    maxWaitMs = STARTUP_RETRY_MAX_WAIT_MS,
    intervalMs = STARTUP_RETRY_INTERVAL_MS,
    sleep = sleepMs,
    now = Date.now,
  }: StartupRetryOptions = {},
): Promise<Readonly<{ settled: Promise<void> }>> => {
  const started = now();

  if (
    (await ensureHostBasePath(docker, {
      logFailure: true,
      timeoutMs: STARTUP_INSPECT_TIMEOUT_MS,
    })) === 'settled'
  ) {
    return { settled: Promise.resolve() };
  }

  const retry = async (): Promise<void> => {
    const waited = now() - started;

    if (waited >= maxWaitMs) {
      getLogger().warn(
        `[base-path] Docker did not answer within ${maxWaitMs} ms; BASE_PATH "${process.env.BASE_PATH ?? ''}" is resolved before the next operation instead`,
      );
      return;
    }

    await sleep(Math.min(intervalMs, maxWaitMs - waited));

    if ((await ensureHostBasePath(docker)) === 'settled') {
      return;
    }

    await retry();
  };

  return { settled: retry() };
};

export default resolveHostBasePath;
