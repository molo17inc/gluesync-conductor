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
  WatchControlOperationOptions,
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
// install for good: a hold is ignored this long after it started. A day, since
// the data copy of a rollback or restore of a very large Core Hub can take
// hours, and healing in the middle of it is worse than waiting for a hang.
// startedAt is Control's clock: a drift of minutes does not matter here
const DEFAULT_MAX_HOLD_SECONDS = 24 * 3600;

const POLL_MS = 2000;

// How often the background watch looks at the marker
const WATCH_MS = 5000;

// state: the last state logged; unreadable: whether the marker could not be read at the last look
const lastSeen = new Map<'state' | 'unreadable', string>([
  ['state', 'none'],
  ['unreadable', 'no'],
]);

// Per marker path: the heartbeat seen at the last look, and when the Conductor
// last saw it move forward, by its own clock (undefined: not seen move yet)
const beats = new Map<
  string,
  Readonly<{ heartbeatAt: number; beatAt?: number }>
>();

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
// still says that Control is at work (its modification time says since when).
// Such a read has no startedAt, so the longest hold does not apply to it; it
// still goes stale like any other once Control stops writing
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

// When the Conductor last saw the heartbeat of the marker at `path` move
// forward, by its own clock. A heartbeat that moves back (Control's clock was
// set back) is not a beat; the next one forward is
const lastBeat = (
  path: string,
  heartbeatAt: number,
  now: () => number,
): number | undefined => {
  const previous = beats.get(path);
  const beatAt =
    previous && heartbeatAt > previous.heartbeatAt ? now() : previous?.beatAt;
  beats.set(path, { heartbeatAt, beatAt });
  return beatAt;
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
    beats.delete(path);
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
  const beatAt = lastBeat(path, marker.heartbeatAt, now);

  // Control writes heartbeatAt with the host's clock, which the clock of a
  // WSL2 or Docker Desktop VM can drift away from after a sleep: once the
  // Conductor has seen the heartbeat move, its own clock says whether it still
  // moves. Until then the two clocks are all it has, and a heartbeat far in the
  // future is from a clock that was wrong while Control ran (and was killed):
  // left as recent, it would hold the install for hours
  const stale =
    beatAt === undefined
      ? Math.abs(heartbeatAge) > staleMs(env)
      : now() - beatAt > staleMs(env);

  if (stale) {
    logChange(`stale ${since}`, () =>
      getLogger().warn(
        {
          path,
          operation: marker.operation,
          since,
          heartbeatAgeMs: heartbeatAge,
          lastBeatAgeMs: beatAt === undefined ? undefined : now() - beatAt,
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

/** True while a marker is there whose heartbeat the Conductor has not seen move yet. */
const anyUnproven = (): boolean =>
  [...beats.values()].some(seen => seen.beatAt === undefined);

/**
 * Resolves once Gluesync Control holds the install no more (its marker is
 * gone or stale). For startup work that runs outside the action gate.
 * With `watchForBeatMs`, a marker that is there but that the clocks call stale
 * is watched that long for a beat first: at startup the Conductor has not seen
 * it move yet, and a clock that drifted would otherwise let the startup heals
 * run under a Control that is still at work.
 */
export const waitWhileControlOperation = async ({
  read = () => readControlOperationAsync(),
  onWait,
  pause = pollPause,
  watchForBeatMs = 0,
  unproven = anyUnproven,
  now = Date.now,
}: WaitWhileControlOperationOptions = {}): Promise<void> => {
  const until = now() + watchForBeatMs;

  /* eslint-disable functional/no-let, no-await-in-loop, no-restricted-syntax, functional/no-loop-statements -- a wait that can last hours: each look waits for the last, and calling itself instead would chain one promise per look */
  let running = await read();
  let said = false;

  while (running !== undefined || (unproven() && now() < until)) {
    if (running && !said) {
      said = true;
      onWait?.(running);
    }

    await pause();
    running = await read();
  }
  /* eslint-enable functional/no-let, no-await-in-loop, no-restricted-syntax, functional/no-loop-statements */
};

/**
 * Looks at the marker every few seconds in the background, so that the
 * Conductor has seen its heartbeat move before anything asks whether Control
 * holds the install (a proxy that Control's own `compose up` restarted, a
 * request): a first look can only compare the clocks. Started once, at startup.
 */
export const watchControlOperation = ({
  read = () => readControlOperationAsync(),
  everyMs = WATCH_MS,
}: WatchControlOperationOptions = {}): Readonly<{ stop: () => void }> => {
  const cell = new Map<'stopped', boolean>([['stopped', false]]);

  const look = (): void => {
    setTimeout(() => {
      if (cell.get('stopped')) {
        return;
      }
      Promise.resolve()
        .then(read)
        .catch((error: unknown) =>
          getLogger().warn(
            { error },
            '[control-operation] the background look at the Gluesync Control marker failed',
          ),
        )
        .finally(look);
    }, everyMs).unref();
  };

  look();

  return {
    stop: () => {
      cell.set('stopped', true);
    },
  };
};
