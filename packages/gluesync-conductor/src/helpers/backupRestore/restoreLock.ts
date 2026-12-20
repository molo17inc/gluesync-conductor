import {
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Logger } from 'pino';

import { getLogger } from '../../utils/logger';
import {
  RESTORE_LOCK_FILENAME,
  type RestoreLockRecord,
  type RestorePhase,
} from './backupRestore.model';

// eslint-disable-next-line functional/no-classes -- typed Error subclass for instanceof checks
export class RestoreLockHeldError extends Error {
  public readonly existingLock: RestoreLockRecord | null;

  constructor(message: string, existingLock: RestoreLockRecord | null = null) {
    super(message);
    this.name = 'RestoreLockHeldError';
    this.existingLock = existingLock;
  }
}

// eslint-disable-next-line functional/no-mixed-types -- config and callbacks
export type StaleLockRecoveryOptions = Readonly<{
  staleMs: number;
  now?: () => number;
  isPidAlive?: (pid: number) => boolean;
  isContainerRunning?: (containerId: string) => Promise<boolean>;
  cleanupContainer?: (containerId: string) => Promise<void>;
  isSwarmServiceActive?: (serviceId: string) => Promise<boolean>;
  cleanupSwarmService?: (serviceId: string) => Promise<void>;
  logger?: Pick<Logger, 'info' | 'warn' | 'error'>;
}>;

export type StaleLockRecoveryResult = Readonly<{
  recovered: boolean;
  previousLock: RestoreLockRecord | null;
  reason?: string;
}>;

// eslint-disable-next-line functional/no-mixed-types -- lockPath metadata next to lock methods
export type RestoreLockManager = Readonly<{
  lockPath: string;
  read: () => Promise<RestoreLockRecord | null>;
  isLocked: () => Promise<boolean>;
  acquire: (
    params: Readonly<{
      runId: string;
      phase?: RestorePhase;
      containerId?: string | null;
      swarmServiceId?: string | null;
    }>,
  ) => Promise<RestoreLockRecord>;
  update: (
    patch: Readonly<{
      phase?: RestorePhase;
      containerId?: string | null;
      swarmServiceId?: string | null;
    }>,
  ) => Promise<RestoreLockRecord | null>;
  release: (runId?: string) => Promise<boolean>;
  recoverStaleLock: (
    options: StaleLockRecoveryOptions,
  ) => Promise<StaleLockRecoveryResult>;
}>;

export const defaultIsPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === 'EPERM';
  }
};

const isLockRecord = (value: unknown): value is RestoreLockRecord => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.runId === 'string' &&
    typeof obj.pid === 'number' &&
    typeof obj.startedAt === 'string' &&
    typeof obj.phase === 'string'
  );
};

const cleanupStaleLockResources = async (
  existing: RestoreLockRecord,
  recoveryOpts: StaleLockRecoveryOptions,
  log: Readonly<Pick<Logger, 'info' | 'warn' | 'error'>>,
): Promise<void> => {
  if (existing.containerId && recoveryOpts.cleanupContainer) {
    await recoveryOpts
      .cleanupContainer(existing.containerId)
      .catch((error: unknown) => {
        log.warn(
          { error, containerId: existing.containerId },
          '[backup-restore] failed to clean up stale restore container',
        );
      });
  }

  if (existing.swarmServiceId && recoveryOpts.cleanupSwarmService) {
    await recoveryOpts
      .cleanupSwarmService(existing.swarmServiceId)
      .catch((error: unknown) => {
        log.warn(
          { error, swarmServiceId: existing.swarmServiceId },
          '[backup-restore] failed to clean up stale restore Swarm service',
        );
      });
  }
};

/**
 * Atomic file-backed restore lock at `<rootPath>/.restore-lock.json`.
 *
 * Uses O_CREAT | O_EXCL (`wx`) for lock acquisition so two concurrent restore
 * attempts cannot race, and supports startup stale-lock recovery when a prior
 * Conductor process crashed mid-restore.
 */
const createRestoreLock = (
  rootPath: string,
  options: Readonly<{
    pid?: number;
    now?: () => Date;
    logger?: Pick<Logger, 'info' | 'warn' | 'error'>;
  }> = {},
): RestoreLockManager => {
  const lockPath = join(rootPath, RESTORE_LOCK_FILENAME);
  const currentPid = options.pid ?? process.pid;
  const now = options.now ?? (() => new Date());
  const logger = options.logger ?? getLogger();

  const read = async (): Promise<RestoreLockRecord | null> => {
    try {
      const raw = await readFile(lockPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      return isLockRecord(parsed) ? parsed : null;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'ENOENT') {
        return null;
      }
      logger.warn(
        { error, lockPath },
        '[backup-restore] failed to read restore lock file',
      );
      return null;
    }
  };

  const isLocked = async (): Promise<boolean> => (await read()) !== null;

  const acquire: RestoreLockManager['acquire'] = async params => {
    await mkdir(dirname(lockPath), { recursive: true });
    const record: RestoreLockRecord = {
      runId: params.runId,
      pid: currentPid,
      containerId: params.containerId ?? null,
      swarmServiceId: params.swarmServiceId ?? null,
      startedAt: now().toISOString(),
      phase: params.phase ?? 'claiming',
    };

    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
      } finally {
        await handle.close();
      }
      return record;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'EEXIST') {
        const existing = await read();
        throw new RestoreLockHeldError(
          existing
            ? `Restore lock already held by run ${existing.runId} (pid ${existing.pid}, phase ${existing.phase})`
            : 'Restore lock file already exists',
          existing,
        );
      }
      throw error;
    }
  };

  const update: RestoreLockManager['update'] = async patch => {
    const existing = await read();
    if (!existing) {
      return null;
    }
    const updated: RestoreLockRecord = {
      ...existing,
      ...(patch.phase !== undefined ? { phase: patch.phase } : {}),
      ...(patch.containerId !== undefined
        ? { containerId: patch.containerId }
        : {}),
      ...(patch.swarmServiceId !== undefined
        ? { swarmServiceId: patch.swarmServiceId }
        : {}),
    };
    const tmpPath = `${lockPath}.${currentPid}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await rename(tmpPath, lockPath);
    return updated;
  };

  const release: RestoreLockManager['release'] = async runId => {
    if (runId !== undefined) {
      const existing = await read();
      if (existing && existing.runId !== runId) {
        return false;
      }
    }
    try {
      await unlink(lockPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return false;
      }
      throw error;
    }
  };

  const recoverStaleLock: RestoreLockManager['recoverStaleLock'] =
    async recoveryOpts => {
      const existing = await read();
      if (!existing) {
        // Remove corrupt/unparseable lock file if present on disk
        try {
          await unlink(lockPath);
          return {
            recovered: true,
            previousLock: null,
            reason: 'corrupt_lock_file',
          };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return { recovered: false, previousLock: null };
          }
          throw error;
        }
      }

      const log = recoveryOpts.logger ?? logger;
      const nowMs = (recoveryOpts.now ?? Date.now)();
      const startedMs = Date.parse(existing.startedAt);
      const ageMs = Number.isFinite(startedMs)
        ? Math.max(0, nowMs - startedMs)
        : Number.POSITIVE_INFINITY;

      const pidAlive = (recoveryOpts.isPidAlive ?? defaultIsPidAlive)(
        existing.pid,
      );
      const containerRunning =
        existing.containerId && recoveryOpts.isContainerRunning
          ? await recoveryOpts
              .isContainerRunning(existing.containerId)
              .catch(() => false)
          : false;
      const swarmActive =
        existing.swarmServiceId && recoveryOpts.isSwarmServiceActive
          ? await recoveryOpts
              .isSwarmServiceActive(existing.swarmServiceId)
              .catch(() => false)
          : false;

      const expired = ageMs >= recoveryOpts.staleMs;
      const staleReason = (() => {
        if (expired) {
          return 'lock_expired';
        }
        if (!pidAlive && !containerRunning && !swarmActive) {
          return 'owner_dead';
        }
        return null;
      })();

      if (!staleReason) {
        return { recovered: false, previousLock: existing };
      }

      log.warn(
        { previousLock: existing, staleReason, ageMs },
        '[backup-restore] recovering stale restore lock on startup',
      );

      await cleanupStaleLockResources(existing, recoveryOpts, log);

      await release();
      return {
        recovered: true,
        previousLock: existing,
        reason: staleReason,
      };
    };

  return {
    lockPath,
    read,
    isLocked,
    acquire,
    update,
    release,
    recoverStaleLock,
  };
};

export default createRestoreLock;
