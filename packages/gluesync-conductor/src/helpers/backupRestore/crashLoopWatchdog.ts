import { statfs } from 'node:fs/promises';

import {
  CLI_EXIT_CODES,
  type CircuitBreakerState,
  type CrashClassification,
} from './backupRestore.model';

export type CrashSample = Readonly<{
  exitCode: number | null;
  oomKilled: boolean;
  errorMessage?: string | null;
  recentLogs?: string | null;
  uptimeMs?: number | null;
}>;

const DISK_FULL_PATTERNS: readonly RegExp[] = [
  /\bENOSPC\b/i,
  /no space left on device/i,
  /\bSQLITE_FULL\b/i,
  /database or disk is full/i,
  /disk full/i,
];

const LICENSE_PATTERNS: readonly RegExp[] = [
  /invalid license/i,
  /license (?:has )?expired/i,
  /license verification failed/i,
  /license check failed/i,
  /missing license/i,
  /bad license/i,
];

const DB_CORRUPTION_PATTERNS: readonly RegExp[] = [
  /\bSQLITE_CORRUPT\b/i,
  /\bSQLITE_NOTADB\b/i,
  /database disk image is malformed/i,
  /file is not a database/i,
  /sqlite.*corrupt/i,
  /failed to initialize database/i,
  /migration failed/i,
  /flyway.*(?:failed|checksum|corrupt)/i,
  /schema.*(?:mismatch|corrupt)/i,
  /pragma integrity_check.*failed/i,
];

// Startup crashes within 2 minutes of container start are considered crash-loop candidates
// when no disqualifying condition (OOMKill, ENOSPC, license) is present.
const MAX_STARTUP_CRASH_UPTIME_MS = 120_000;

/**
 * Classifies a Core Hub container exit to decide whether opt-in Flow B
 * auto-restore may trigger.
 *
 * Explicitly rejects OOMKill (137 / `OOMKilled`), disk-full (`ENOSPC` /
 * `SQLITE_FULL`), invalid/expired license errors, and clean exits (0 / 143)
 * because restoring SQLite cannot fix those faults and would only risk data loss.
 */
export const classifyCoreHubCrash = (
  sample: CrashSample,
): CrashClassification => {
  const combinedText = `${sample.errorMessage ?? ''}\n${sample.recentLogs ?? ''}`;

  if (sample.oomKilled || sample.exitCode === 137) {
    return {
      eligible: false,
      category: 'oom_killed',
      reason:
        'Container was OOMKilled (exit 137); restore cannot fix memory limits',
    };
  }

  if (DISK_FULL_PATTERNS.some(pattern => pattern.test(combinedText))) {
    return {
      eligible: false,
      category: 'disk_full',
      reason:
        'Container failed with disk-full / ENOSPC; restore cannot free disk space',
    };
  }

  if (LICENSE_PATTERNS.some(pattern => pattern.test(combinedText))) {
    return {
      eligible: false,
      category: 'bad_license',
      reason:
        'Container failed with a license error; restore cannot fix license validity',
    };
  }

  if (sample.exitCode === 0 || sample.exitCode === 143) {
    return {
      eligible: false,
      category: 'clean_exit',
      reason: `Container exited cleanly (exit ${sample.exitCode})`,
    };
  }

  if (DB_CORRUPTION_PATTERNS.some(pattern => pattern.test(combinedText))) {
    return {
      eligible: true,
      category: 'startup_db',
      reason:
        'Detected SQLite corruption or database startup/migration failure',
    };
  }

  if (
    sample.exitCode !== null &&
    sample.exitCode > 0 &&
    (sample.uptimeMs === undefined ||
      sample.uptimeMs === null ||
      sample.uptimeMs <= MAX_STARTUP_CRASH_UPTIME_MS)
  ) {
    return {
      eligible: true,
      category: 'startup_db',
      reason: `Non-zero startup crash (exit ${sample.exitCode}) with no OOM/disk/license fault`,
    };
  }

  return {
    eligible: false,
    category: 'unknown',
    reason: 'Exit did not match an eligible startup/DB crash pattern',
  };
};

export type DiskSpaceCheckResult = Readonly<{
  ok: boolean;
  freeBytes: number | null;
  requiredBytes: number;
  reason?: string;
}>;

// Minimum 100 MiB free if backup size is unknown
export const DEFAULT_MIN_FREE_DISK_BYTES = 100 * 1024 * 1024;

/**
 * Checks available free disk space on the filesystem hosting `dirPath`.
 * Requires at least `max(2 * estimatedBackupBytes, minFreeBytes)` so staging
 * scratch files + aside copies never hit ENOSPC mid-restore.
 */
export const checkFreeDiskSpace = async (
  dirPath: string,
  estimatedBackupBytes = 0,
  minFreeBytes = DEFAULT_MIN_FREE_DISK_BYTES,
  statfsFn: typeof statfs = statfs,
): Promise<DiskSpaceCheckResult> => {
  const requiredBytes = Math.max(
    minFreeBytes,
    Math.max(0, Math.floor(estimatedBackupBytes)) * 2,
  );
  try {
    const stats = await statfsFn(dirPath);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(freeBytes)) {
      return {
        ok: false,
        freeBytes: null,
        requiredBytes,
        reason: 'Unable to compute finite free disk bytes from statfs',
      };
    }
    if (freeBytes < requiredBytes) {
      return {
        ok: false,
        freeBytes,
        requiredBytes,
        reason: `Insufficient free disk space: ${freeBytes} bytes free, need at least ${requiredBytes} bytes`,
      };
    }
    return { ok: true, freeBytes, requiredBytes };
  } catch (error) {
    return {
      ok: false,
      freeBytes: null,
      requiredBytes,
      reason: `Disk space check failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

// eslint-disable-next-line functional/no-mixed-types -- settings next to clock callback
export type CrashLoopWatchdogOptions = Readonly<{
  minCrashRestarts: number;
  crashWindowSec: number;
  cooldownSec: number;
  maxAutoRestoresPer24h: number;
  now?: () => number;
}>;

export type CrashEvaluationResult = Readonly<{
  shouldRequestAutoRestore: boolean;
  classification: CrashClassification;
  restartsInWindow: number;
  blockedReason: string | null;
}>;

export type CrashLoopWatchdog = Readonly<{
  recordCrashAndEvaluate: (
    sample: CrashSample,
    context: Readonly<{
      autoRestoreEnabled: boolean;
      keyFileReady: boolean;
      updateOrRestoreActive: boolean;
      diskSpaceOk: boolean;
      diskSpaceReason?: string;
    }>,
  ) => CrashEvaluationResult;
  recordAutoRestoreAttempt: () => void;
  recordRestoreOutcome: (exitCode: number, succeeded: boolean) => void;
  tripBreaker: (reason: string) => void;
  resetBreaker: () => void;
  getCircuitBreakerState: () => CircuitBreakerState;
  getRestartsInWindow: () => number;
}>;

const DAY_MS = 24 * 60 * 60 * 1_000;

const BREAKER_TRIP_EXIT_CODES: ReadonlySet<number> = new Set([
  CLI_EXIT_CODES.EXIT_BAD_KEY,
  CLI_EXIT_CODES.EXIT_INCOMPATIBLE,
  CLI_EXIT_CODES.EXIT_CORRUPT_BUNDLE,
]);

/**
 * Local Flow B crash-loop watchdog with exit classification, sliding restart
 * window, 6h cooldown, max-1-per-24h cap, and circuit breaker.
 */
const createCrashLoopWatchdog = (
  options: CrashLoopWatchdogOptions,
): CrashLoopWatchdog => {
  const now = options.now ?? Date.now;
  const crashTimestampsCell = new Map<'value', readonly number[]>([
    ['value', []],
  ]);
  const attemptTimestampsCell = new Map<'value', readonly number[]>([
    ['value', []],
  ]);
  const breakerCell = new Map<
    'value',
    Readonly<{
      tripped: boolean;
      reason: string | null;
      trippedAt: string | null;
    }>
  >([['value', { tripped: false, reason: null, trippedAt: null }]]);

  const pruneWindow = (
    timestamps: readonly number[],
    windowMs: number,
    nowMs: number,
  ): readonly number[] => timestamps.filter(ts => nowMs - ts <= windowMs);

  const getAttemptsIn24h = (nowMs: number): readonly number[] => {
    const pruned = pruneWindow(
      attemptTimestampsCell.get('value') ?? [],
      DAY_MS,
      nowMs,
    );
    attemptTimestampsCell.set('value', pruned);
    return pruned;
  };

  const getRestartsInWindow = (): number => {
    const nowMs = now();
    const pruned = pruneWindow(
      crashTimestampsCell.get('value') ?? [],
      options.crashWindowSec * 1_000,
      nowMs,
    );
    crashTimestampsCell.set('value', pruned);
    return pruned.length;
  };

  const tripBreaker = (reason: string): void => {
    breakerCell.set('value', {
      tripped: true,
      reason,
      trippedAt: new Date(now()).toISOString(),
    });
  };

  const resetBreaker = (): void => {
    breakerCell.set('value', { tripped: false, reason: null, trippedAt: null });
    crashTimestampsCell.set('value', []);
  };

  const getCircuitBreakerState = (): CircuitBreakerState => {
    const nowMs = now();
    const attempts = getAttemptsIn24h(nowMs);
    const breaker = breakerCell.get('value') ?? {
      tripped: false,
      reason: null,
      trippedAt: null,
    };
    const lastAttempt =
      attempts.length > 0 ? attempts[attempts.length - 1] : null;
    return {
      tripped: breaker.tripped,
      reason: breaker.reason,
      trippedAt: breaker.trippedAt,
      lastAutoRestoreAt: lastAttempt
        ? new Date(lastAttempt).toISOString()
        : null,
      attemptsIn24h: attempts.length,
    };
  };

  const recordAutoRestoreAttempt = (): void => {
    const nowMs = now();
    const attempts = getAttemptsIn24h(nowMs);
    attemptTimestampsCell.set('value', [...attempts, nowMs]);
    // Clear crash window so the same crashes do not immediately re-trigger
    crashTimestampsCell.set('value', []);
  };

  const recordRestoreOutcome = (exitCode: number, succeeded: boolean): void => {
    if (succeeded && exitCode === CLI_EXIT_CODES.EXIT_OK) {
      crashTimestampsCell.set('value', []);
      return;
    }
    if (BREAKER_TRIP_EXIT_CODES.has(exitCode)) {
      tripBreaker(`Restore CLI exited with non-retryable code ${exitCode}`);
    }
  };

  const recordCrashAndEvaluate: CrashLoopWatchdog['recordCrashAndEvaluate'] = (
    sample,
    context,
  ) => {
    const classification = classifyCoreHubCrash(sample);
    const nowMs = now();

    if (!classification.eligible) {
      return {
        shouldRequestAutoRestore: false,
        classification,
        restartsInWindow: getRestartsInWindow(),
        blockedReason: classification.reason,
      };
    }

    const pruned = pruneWindow(
      crashTimestampsCell.get('value') ?? [],
      options.crashWindowSec * 1_000,
      nowMs,
    );
    const updated = [...pruned, nowMs];
    crashTimestampsCell.set('value', updated);
    const restartsInWindow = updated.length;

    if (!context.autoRestoreEnabled) {
      return {
        shouldRequestAutoRestore: false,
        classification,
        restartsInWindow,
        blockedReason: 'Flow B auto-restore is disabled',
      };
    }

    if (!context.keyFileReady) {
      return {
        shouldRequestAutoRestore: false,
        classification,
        restartsInWindow,
        blockedReason: 'Recovery key file is not ready',
      };
    }

    if (context.updateOrRestoreActive) {
      return {
        shouldRequestAutoRestore: false,
        classification,
        restartsInWindow,
        blockedReason: 'An update or restore is already active',
      };
    }

    const breaker = getCircuitBreakerState();
    if (breaker.tripped) {
      return {
        shouldRequestAutoRestore: false,
        classification,
        restartsInWindow,
        blockedReason: `Circuit breaker tripped: ${breaker.reason ?? 'unknown'}`,
      };
    }

    if (restartsInWindow < options.minCrashRestarts) {
      return {
        shouldRequestAutoRestore: false,
        classification,
        restartsInWindow,
        blockedReason: `Restart threshold not reached (${restartsInWindow}/${options.minCrashRestarts})`,
      };
    }

    if (!context.diskSpaceOk) {
      return {
        shouldRequestAutoRestore: false,
        classification,
        restartsInWindow,
        blockedReason:
          context.diskSpaceReason ?? 'Insufficient free disk space for restore',
      };
    }

    const attempts = getAttemptsIn24h(nowMs);
    if (attempts.length >= options.maxAutoRestoresPer24h) {
      tripBreaker(
        `Auto-restore cap reached (${attempts.length}/${options.maxAutoRestoresPer24h} in 24h) and Core Hub crashed again`,
      );
      return {
        shouldRequestAutoRestore: false,
        classification,
        restartsInWindow,
        blockedReason:
          'Max auto-restores per 24h reached; circuit breaker tripped',
      };
    }

    const lastAttempt =
      attempts.length > 0 ? attempts[attempts.length - 1] : null;
    if (
      lastAttempt !== null &&
      nowMs - lastAttempt < options.cooldownSec * 1_000
    ) {
      return {
        shouldRequestAutoRestore: false,
        classification,
        restartsInWindow,
        blockedReason: 'Auto-restore cooldown window has not elapsed',
      };
    }

    return {
      shouldRequestAutoRestore: true,
      classification,
      restartsInWindow,
      blockedReason: null,
    };
  };

  return {
    recordCrashAndEvaluate,
    recordAutoRestoreAttempt,
    recordRestoreOutcome,
    tripBreaker,
    resetBreaker,
    getCircuitBreakerState,
    getRestartsInWindow,
  };
};

export default createCrashLoopWatchdog;
