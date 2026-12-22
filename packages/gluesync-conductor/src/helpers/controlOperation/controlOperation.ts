import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { RunningAction } from '../actionGate/actionGate.model';
import { getKitFolderSync } from '../composeFile/composeBackup/composeBackup';
import { getLogger } from '../../utils/logger';
import {
  ReadControlOperation,
  ReadControlOperationOptions,
  WaitWhileControlOperationOptions,
} from './controlOperation.model';
import { ControlOperationRunningError } from './controlOperation.errors';
import describeOperation, {
  controlOperationRunning,
} from './controlOperation.text';

// Gluesync Control (the `gluesync` command and the Windows Control window)
// updates, restores and rolls back the stack on its own: it stops Core Hub,
// rewrites the compose file and runs `compose up`. Its lock is on the host
// (/var/lib/gluesync, C:\ProgramData\MOLO17\Gluesync), which this container
// does not mount, so while it works it also writes this marker in the install
// folder, refreshes its heartbeat and removes it at the end. Recreating a
// service or rewriting the compose file meanwhile made its updates fail with
// "No such container" and lost its compose writes.
export const CONTROL_OPERATION_FILE = '.gluesync-control-operation.json';

const ACTION_PREFIX = 'gluesync-control-';
const UNNAMED_OPERATION = 'operation';
const OPERATION_NAME = /^[a-z][a-z-]{0,31}$/;

// Control refreshes the heartbeat every 15 s: a marker not refreshed for this
// long belongs to a Control that was killed or a host that rebooted
const DEFAULT_STALE_SECONDS = 120;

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

// undefined: no marker; UNREADABLE: whether there is one cannot be told
const readMarker = (path: string): Marker | typeof UNREADABLE | undefined => {
  const modifiedMs = (() => {
    try {
      return statSync(path).mtimeMs;
    } catch (error) {
      if (isMissing(error)) {
        return readable(undefined);
      }
      warnUnreadable(path, error, 'ignored');
      return UNREADABLE;
    }
  })();

  if (modifiedMs === undefined || modifiedMs === UNREADABLE) {
    return modifiedMs;
  }

  try {
    return readable(parseMarker(readFileSync(path, 'utf8'), modifiedMs));
  } catch (error) {
    if (isMissing(error)) {
      return readable(undefined);
    }
    // It is there: Control rewrites it at every heartbeat, so its modification time says whether it is held
    warnUnreadable(path, error, 'judged by its modification time');
    return { operation: UNNAMED_OPERATION, heartbeatAt: modifiedMs };
  }
};

/**
 * What Gluesync Control is doing to this install, as a running action of the
 * container-action gate (`gluesync-control-<operation>`), or undefined when it
 * does nothing, its marker is stale, or CONTROL_OPERATION_WAIT=false.
 * Synchronous: it is read on every entry to the gate.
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
  const marker = readMarker(path);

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

  logChange(`held ${since}`, () =>
    getLogger().info(
      { operation: marker.operation, since },
      '[control-operation] Gluesync Control is working on this install: services are not recreated and the compose file is not written until it ends',
    ),
  );

  return { action: `${ACTION_PREFIX}${marker.operation}`, ids: [], since };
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

/** For a log line: the compose file is left to Gluesync Control. */
export const leftToControl = (
  held: Readonly<ControlOperationRunningError>,
): string =>
  `the compose file is left as Gluesync Control writes it and nothing is recreated again: ${controlOperationRunning(held.operation, held.since)}`;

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
  read = () => readControlOperation(),
  onWait,
  pause = pollPause,
}: WaitWhileControlOperationOptions = {}): Promise<void> => {
  const look = async (waited: boolean): Promise<void> => {
    const running = read();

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
