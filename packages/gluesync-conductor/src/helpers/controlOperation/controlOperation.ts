import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { RunningAction } from '../actionGate/actionGate.model';
import { getKitFolderSync } from '../composeFile/composeBackup/composeBackup';
import { getLogger } from '../../utils/logger';
import {
  ReadControlOperation,
  WaitWhileControlOperationOptions,
} from './controlOperation.model';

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

const lastSeen = new Map<'state', string>([['state', 'none']]);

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

const readMarker = (path: string): Marker | undefined => {
  try {
    const modifiedMs = statSync(path).mtimeMs;
    return parseMarker(readFileSync(path, 'utf8'), modifiedMs);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'ENOENT') {
      getLogger().warn(
        { path, error },
        '[control-operation] the Gluesync Control marker cannot be read: ignored',
      );
    }
    return undefined;
  }
};

// One line when the state changes, not one per look at the gate
const logChange = (state: string, log: () => void): void => {
  if (lastSeen.get('state') !== state) {
    lastSeen.set('state', state);
    log();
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

  if (!marker) {
    logChange('none', () =>
      getLogger().info(
        '[control-operation] Gluesync Control has finished: services are recreated again',
      ),
    );
    return undefined;
  }

  const heartbeatAge = now() - marker.heartbeatAt;
  const since = new Date(marker.startedAt ?? marker.heartbeatAt).toISOString();

  if (heartbeatAge > staleMs(env)) {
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

/** True when the running action is Gluesync Control's, not one of the Conductor's. */
export const isControlOperation = (running: RunningAction): boolean =>
  running.action.startsWith(ACTION_PREFIX);

const article = (operation: string): string =>
  /^[aeiou]/.test(operation) ? 'an' : 'a';

/** For a refusal: what Gluesync Control runs and since when. */
export const describeControlOperation = (running: RunningAction): string => {
  const operation = running.action.slice(ACTION_PREFIX.length);
  return `Gluesync Control is running ${article(operation)} ${operation} on this server (started at ${running.since}); try again when it has finished`;
};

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
