import { readFileSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { RunningAction } from '../actionGate/actionGate.model';
import {
  getKitFolder,
  getKitFolderSync,
} from '../composeFile/composeBackup/composeBackup';
import { getLogger } from '../../utils/logger';
import {
  ReadControlOperation,
  ReadControlOperationAsync,
  ReadControlOperationOptions,
  WaitWhileControlOperationOptions,
} from './controlOperation.model';
import { ControlOperationRunningError } from './controlOperation.errors';
import describeOperation, {
  controlOperationRunning,
} from './controlOperation.text';
import CONTROL_OPERATION_FILE from './controlOperation.constants';

export { CONTROL_OPERATION_FILE };

const ACTION_PREFIX = 'gluesync-control-';
const UNNAMED_OPERATION = 'operation';
const OPERATION_NAME = /^[a-z][a-z-]{0,31}$/;

// Control refreshes the heartbeat every 15 s: a marker not refreshed for this
// long belongs to a Control that was killed or a host that rebooted
const DEFAULT_STALE_SECONDS = 120;

// A Control that hangs while its heartbeat timer still runs would hold the
// install for good: a hold is ignored this long after it started. Generous,
// since the data copy of a rollback or restore of a large Core Hub is slow
const DEFAULT_MAX_HOLD_SECONDS = 4 * 3600;

const POLL_MS = 2000;

// state: the last state logged; unreadable: whether the marker could not be read at the last look
const lastSeen = new Map<'state' | 'unreadable', string>([
  ['state', 'none'],
  ['unreadable', 'no'],
]);

const staleMs = (env: Readonly<NodeJS.ProcessEnv>): number => {
  const seconds = Number(env.CONTROL_OPERATION_STALE_SECONDS?.trim() ?? '');
  return Number.isFinite(seconds) && seconds > 0
    ? seconds * 1000
    : DEFAULT_STALE_SECONDS * 1000;
};

const maxHoldMs = (env: Readonly<NodeJS.ProcessEnv>): number => {
  const seconds = Number(env.CONTROL_OPERATION_MAX_HOLD_SECONDS?.trim() ?? '');
  return Number.isFinite(seconds) && seconds > 0
    ? seconds * 1000
    : DEFAULT_MAX_HOLD_SECONDS * 1000;
};

const isOff = (env: Readonly<NodeJS.ProcessEnv>): boolean =>
  env.CONTROL_OPERATION_WAIT?.trim().toLowerCase() === 'false';

type Marker = Readonly<{
  operation: string;
  startedAt?: number;
  heartbeatAt: number;
}>;

const timeOf = (value: unknown): number | undefined => {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? undefined : ms;
};

const operationOf = (value: unknown): string =>
  typeof value === 'string' && OPERATION_NAME.test(value)
    ? value
    : UNNAMED_OPERATION;

// Control writes the file in place: a read can catch it half written, which
// still says that Control is at work (its modification time says since when)
const parseMarker = (text: string, modifiedMs: number): Marker => {
  try {
    const raw = JSON.parse(text.replace(/^\uFEFF/, '')) as Readonly<
      Record<string, unknown>
    > | null;
    return {
      operation: operationOf(raw?.operation),
      startedAt: timeOf(raw?.startedAt),
      heartbeatAt: timeOf(raw?.heartbeatAt) ?? modifiedMs,
    };
  } catch {
    return { operation: UNNAMED_OPERATION, heartbeatAt: modifiedMs };
  }
};

// One line when the state changes, not one per look at the gate
const logChange = (state: string, log: () => void): void => {
  if (lastSeen.get('state') !== state) {
    lastSeen.set('state', state);
    log();
  }
};

const isMissing = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === 'ENOENT';

const UNREADABLE = 'unreadable';

// Once until the marker can be read again, not at every look at the gate
const warnUnreadable = (path: string, error: unknown, judged: string): void => {
  if (lastSeen.get('unreadable') !== 'yes') {
    lastSeen.set('unreadable', 'yes');
    getLogger().warn(
      { path, error },
      `[control-operation] the Gluesync Control marker cannot be read: ${judged}`,
    );
  }
};

const readable = <T>(value: T): T => {
  lastSeen.set('unreadable', 'no');
  return value;
};

// What a look at the marker found, synchronously or not
type Look =
  | Readonly<{ kind: 'no-stat'; error: unknown }>
  | Readonly<{ kind: 'no-read'; modifiedMs: number; error: unknown }>
  | Readonly<{ kind: 'read'; modifiedMs: number; text: string }>;

const lookSync = (path: string): Look => {
  const modifiedMs = (() => {
    try {
      return statSync(path).mtimeMs;
    } catch (error) {
      return { error };
    }
  })();
  if (typeof modifiedMs !== 'number') {
    return { kind: 'no-stat', error: modifiedMs.error };
  }
  try {
    return { kind: 'read', modifiedMs, text: readFileSync(path, 'utf8') };
  } catch (error) {
    return { kind: 'no-read', modifiedMs, error };
  }
};

const lookAsync = async (path: string): Promise<Look> => {
  const modifiedMs = await stat(path).then(
    found => found.mtimeMs,
    (error: unknown) => ({ error }),
  );
  if (typeof modifiedMs !== 'number') {
    return { kind: 'no-stat', error: modifiedMs.error };
  }
  return readFile(path, 'utf8').then(
    (text): Look => ({ kind: 'read', modifiedMs, text }),
    (error: unknown): Look => ({ kind: 'no-read', modifiedMs, error }),
  );
};

// undefined: no marker; UNREADABLE: whether there is one cannot be told (the
// folder cannot be looked at), so it is ignored, with a warning
const markerOf = (
  path: string,
  look: Look,
): Marker | typeof UNREADABLE | undefined => {
  if (look.kind === 'no-stat') {
    if (isMissing(look.error)) {
      return readable(undefined);
    }
    warnUnreadable(path, look.error, 'ignored');
    return UNREADABLE;
  }
  if (look.kind === 'read') {
    return readable(parseMarker(look.text, look.modifiedMs));
  }
  if (isMissing(look.error)) {
    return readable(undefined);
  }
  // It is there: Control rewrites it at every heartbeat, so its modification time says whether it is held
  warnUnreadable(path, look.error, 'judged by its modification time');
  return { operation: UNNAMED_OPERATION, heartbeatAt: look.modifiedMs };
};

const judge = (
  path: string,
  marker: Marker | typeof UNREADABLE | undefined,
  now: () => number,
  env: Readonly<NodeJS.ProcessEnv>,
): RunningAction | undefined => {
  if (marker === UNREADABLE) {
    return undefined;
  }

  if (!marker) {
    // said only after a hold: not at the first look, nor after a marker that could not be read
    const wasHeld = lastSeen.get('state')?.startsWith('held') ?? false;
    logChange('none', () => {
      if (wasHeld) {
        getLogger().info(
          '[control-operation] Gluesync Control has finished: services are recreated again',
        );
      }
    });
    return undefined;
  }

  const heartbeatAge = now() - marker.heartbeatAt;
  const since = new Date(marker.startedAt ?? marker.heartbeatAt).toISOString();

  // A heartbeat far in the future is from a clock that was wrong while Control
  // ran (and was killed): left as recent, it would hold the install for hours
  if (Math.abs(heartbeatAge) > staleMs(env)) {
    logChange(`stale ${since}`, () =>
      getLogger().warn(
        {
          path,
          operation: marker.operation,
          since,
          heartbeatAgeMs: heartbeatAge,
        },
        '[control-operation] the Gluesync Control marker is stale (its heartbeat stopped): ignored',
      ),
    );
    return undefined;
  }

  if (
    marker.startedAt !== undefined &&
    now() - marker.startedAt > maxHoldMs(env)
  ) {
    logChange(`too long ${since}`, () =>
      getLogger().warn(
        { path, operation: marker.operation, since },
        '[control-operation] Gluesync Control has held this install for longer than CONTROL_OPERATION_MAX_HOLD_SECONDS: its marker is ignored, and services are recreated again',
      ),
    );
    return undefined;
  }

  logChange(`held ${since}`, () =>
    getLogger().info(
      { operation: marker.operation, since },
      '[control-operation] Gluesync Control is working on this install: services are not recreated and the compose file is not written until it ends',
    ),
  );

  return { action: `${ACTION_PREFIX}${marker.operation}`, ids: [], since };
};

/**
 * What Gluesync Control is doing to this install, as a running action of the
 * container-action gate (`gluesync-control-<operation>`), or undefined when it
 * does nothing, its marker is stale or held for too long, or
 * CONTROL_OPERATION_WAIT=false.
 * Synchronous, for the two checks that must not yield before they act: the
 * gate's entry (checked and taken in one go, so that no action starts in
 * between) and the guard right before a write of the compose file or .env.
 * Everything that only waits uses readControlOperationAsync.
 */
export const readControlOperation: ReadControlOperation = ({
  folder = getKitFolderSync,
  now = Date.now,
  env = process.env,
} = {}) => {
  if (isOff(env)) {
    return undefined;
  }
  const path = join(folder(), CONTROL_OPERATION_FILE);
  return judge(path, markerOf(path, lookSync(path)), now, env);
};

/** readControlOperation without blocking on the file: for the loops that wait for Control. */
export const readControlOperationAsync: ReadControlOperationAsync = async ({
  folder,
  now = Date.now,
  env = process.env,
} = {}) => {
  if (isOff(env)) {
    return undefined;
  }
  const path = join(
    folder ? folder() : await getKitFolder(),
    CONTROL_OPERATION_FILE,
  );
  return judge(path, markerOf(path, await lookAsync(path)), now, env);
};

/**
 * Throws ControlOperationRunningError while Gluesync Control holds the
 * install: for every write of a file Control writes too (the compose file,
 * .env), whether or not the caller went through the action gate.
 */
export const assertNoControlOperation = (
  file: string,
  options?: ReadControlOperationOptions,
): void => {
  const running = readControlOperation(options);
  if (running) {
    throw new ControlOperationRunningError(
      file,
      running.action.slice(ACTION_PREFIX.length),
      running.since,
    );
  }
};

/**
 * Runs `restore` (the roll back of a failed heal or change, which writes the
 * compose file back) and returns the ControlOperationRunningError it was
 * refused with when Gluesync Control took the install meanwhile, for the
 * caller to log and stop: the compose file is Control's then, and recreating
 * services again is what made its updates fail.
 */
export const restoreUnlessControlHolds = async (
  restore: () => Promise<void>,
): Promise<ControlOperationRunningError | undefined> => {
  try {
    await restore();
    return undefined;
  } catch (error) {
    if (error instanceof ControlOperationRunningError) {
      return error;
    }
    throw error;
  }
};

/** For a log line: the compose file is left to Gluesync Control, and the files of the change with it. */
export const leftToControl = (
  held: Readonly<ControlOperationRunningError>,
): string =>
  `nothing is put back and nothing is recreated again: the compose file is Gluesync Control's now, and the change's own files stay as it wrote them, and it runs again once Control has finished: ${controlOperationRunning(held.operation, held.since)}`;

/** For a heal's outcome: its recreate failed while Gluesync Control held the install. */
export const LEFT_TO_CONTROL_OUTCOME =
  'recreate failed while Gluesync Control works on this install: the files are left as the heal wrote them';

/** True when the running action is Gluesync Control's, not one of the Conductor's. */
export const isControlOperation = (running: RunningAction): boolean =>
  running.action.startsWith(ACTION_PREFIX);

/** For a refusal: what Gluesync Control runs and since when. */
export const describeControlOperation = (running: RunningAction): string =>
  describeOperation(running.action.slice(ACTION_PREFIX.length), running.since);

const pollPause = (): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, POLL_MS);
  });

/**
 * Resolves once Gluesync Control holds the install no more (its marker is
 * gone or stale). For startup work that runs outside the action gate.
 */
export const waitWhileControlOperation = async ({
  read = () => readControlOperationAsync(),
  onWait,
  pause = pollPause,
}: WaitWhileControlOperationOptions = {}): Promise<void> => {
  const look = async (waited: boolean): Promise<void> => {
    const running = await read();

    if (!running) {
      return;
    }

    if (!waited) {
      onWait?.(running);
    }

    await pause();
    await look(true);
  };

  await look(false);
};
