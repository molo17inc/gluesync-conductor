import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import createCrashLoopWatchdog, {
  checkFreeDiskSpace,
  classifyCoreHubCrash,
} from './crashLoopWatchdog';
import { CLI_EXIT_CODES } from './backupRestore.model';

describe('crashLoopWatchdog', () => {
  it('rejects OOMKill (137), disk-full (ENOSPC), bad license, and clean exits', () => {
    assert.equal(
      classifyCoreHubCrash({ exitCode: 137, oomKilled: false }).eligible,
      false,
    );
    assert.equal(
      classifyCoreHubCrash({ exitCode: 1, oomKilled: true }).category,
      'oom_killed',
    );
    assert.equal(
      classifyCoreHubCrash({
        exitCode: 1,
        oomKilled: false,
        recentLogs: 'java.io.IOException: ENOSPC: no space left on device',
      }).category,
      'disk_full',
    );
    assert.equal(
      classifyCoreHubCrash({
        exitCode: 1,
        oomKilled: false,
        recentLogs: 'ERROR: License has expired for this installation',
      }).category,
      'bad_license',
    );
    assert.equal(
      classifyCoreHubCrash({ exitCode: 0, oomKilled: false }).category,
      'clean_exit',
    );
    assert.equal(
      classifyCoreHubCrash({ exitCode: 143, oomKilled: false }).category,
      'clean_exit',
    );
  });

  it('accepts SQLite corruption and non-zero startup crashes', () => {
    const corrupt = classifyCoreHubCrash({
      exitCode: 1,
      oomKilled: false,
      recentLogs: 'SQLITE_CORRUPT: database disk image is malformed',
    });
    assert.equal(corrupt.eligible, true);
    assert.equal(corrupt.category, 'startup_db');

    const startup = classifyCoreHubCrash({
      exitCode: 2,
      oomKilled: false,
      uptimeMs: 12_000,
    });
    assert.equal(startup.eligible, true);
  });

  it('checks free disk space against max(2x backup size, minFreeBytes)', async () => {
    const okRes = await checkFreeDiskSpace(
      '/tmp',
      50 * 1024 * 1024,
      100 * 1024 * 1024,
      (async () => ({ bavail: 100_000, bsize: 4096 })) as any,
    );
    assert.equal(okRes.ok, true);

    const lowRes = await checkFreeDiskSpace(
      '/tmp',
      500 * 1024 * 1024,
      100 * 1024 * 1024,
      (async () => ({ bavail: 1000, bsize: 4096 })) as any,
    );
    assert.equal(lowRes.ok, false);
  });

  it('triggers Flow B only after minCrashRestarts, enforces 24h cap, and trips breaker on bad key', () => {
    let clock = 1_000_000;
    const watchdog = createCrashLoopWatchdog({
      minCrashRestarts: 5,
      crashWindowSec: 600,
      cooldownSec: 21_600,
      maxAutoRestoresPer24h: 1,
      now: () => clock,
    });

    const ctx = {
      autoRestoreEnabled: true,
      keyFileReady: true,
      updateOrRestoreActive: false,
      diskSpaceOk: true,
    };

    const dbCrash = {
      exitCode: 1,
      oomKilled: false,
      recentLogs: 'SQLITE_CORRUPT: database disk image is malformed',
    };

    // OOMKill never counts
    Array.from({ length: 6 }).forEach(() => {
      const res = watchdog.recordCrashAndEvaluate(
        { exitCode: 137, oomKilled: true },
        ctx,
      );
      assert.equal(res.shouldRequestAutoRestore, false);
    });

    // 4 DB crashes: below threshold
    Array.from({ length: 4 }).forEach(() => {
      clock += 5_000;
      const res = watchdog.recordCrashAndEvaluate(dbCrash, ctx);
      assert.equal(res.shouldRequestAutoRestore, false);
    });

    // 5th DB crash: triggers!
    clock += 5_000;
    const fifth = watchdog.recordCrashAndEvaluate(dbCrash, ctx);
    assert.equal(fifth.shouldRequestAutoRestore, true);
    watchdog.recordAutoRestoreAttempt();

    // Another 5 crashes within 24h trips circuit breaker
    Array.from({ length: 5 }).forEach(() => {
      clock += 5_000;
      const res = watchdog.recordCrashAndEvaluate(dbCrash, ctx);
      assert.equal(res.shouldRequestAutoRestore, false);
    });
    assert.equal(watchdog.getCircuitBreakerState().tripped, true);

    // Reset breaker, then verify EXIT_BAD_KEY trips breaker immediately
    watchdog.resetBreaker();
    assert.equal(watchdog.getCircuitBreakerState().tripped, false);
    watchdog.recordRestoreOutcome(CLI_EXIT_CODES.EXIT_BAD_KEY, false);
    assert.equal(watchdog.getCircuitBreakerState().tripped, true);
  });

  it('handles unknown crash category, statfs failure, and all Flow B gate blocks including cooldown', async () => {
    assert.equal(
      classifyCoreHubCrash({ exitCode: null, oomKilled: false }).category,
      'unknown',
    );
    assert.equal(
      classifyCoreHubCrash({ exitCode: 1, oomKilled: false, uptimeMs: 500_000 })
        .eligible,
      false,
    );

    const errDisk = await checkFreeDiskSpace('/tmp', 0, 1024, async () => {
      throw new Error('statfs boom');
    });
    assert.equal(errDisk.ok, false);

    let clock = 5_000_000;
    const watchdog = createCrashLoopWatchdog({
      minCrashRestarts: 1,
      crashWindowSec: 600,
      cooldownSec: 21_600,
      maxAutoRestoresPer24h: 2,
      now: () => clock,
    });
    const dbCrash = {
      exitCode: 1,
      oomKilled: false,
      recentLogs: 'SQLITE_CORRUPT',
    };

    assert.equal(
      watchdog.recordCrashAndEvaluate(dbCrash, {
        autoRestoreEnabled: false,
        keyFileReady: true,
        updateOrRestoreActive: false,
        diskSpaceOk: true,
      }).shouldRequestAutoRestore,
      false,
    );
    assert.equal(
      watchdog.recordCrashAndEvaluate(dbCrash, {
        autoRestoreEnabled: true,
        keyFileReady: false,
        updateOrRestoreActive: false,
        diskSpaceOk: true,
      }).shouldRequestAutoRestore,
      false,
    );
    assert.equal(
      watchdog.recordCrashAndEvaluate(dbCrash, {
        autoRestoreEnabled: true,
        keyFileReady: true,
        updateOrRestoreActive: true,
        diskSpaceOk: true,
      }).shouldRequestAutoRestore,
      false,
    );
    assert.equal(
      watchdog.recordCrashAndEvaluate(dbCrash, {
        autoRestoreEnabled: true,
        keyFileReady: true,
        updateOrRestoreActive: false,
        diskSpaceOk: false,
      }).shouldRequestAutoRestore,
      false,
    );

    // Trigger 1st attempt, then verify cooldown blocks 2nd attempt until 6h elapses
    assert.equal(
      watchdog.recordCrashAndEvaluate(dbCrash, {
        autoRestoreEnabled: true,
        keyFileReady: true,
        updateOrRestoreActive: false,
        diskSpaceOk: true,
      }).shouldRequestAutoRestore,
      true,
    );
    watchdog.recordAutoRestoreAttempt();
    clock += 60_000;
    const duringCooldown = watchdog.recordCrashAndEvaluate(dbCrash, {
      autoRestoreEnabled: true,
      keyFileReady: true,
      updateOrRestoreActive: false,
      diskSpaceOk: true,
    });
    assert.equal(duringCooldown.shouldRequestAutoRestore, false);
    assert.ok(duringCooldown.blockedReason?.includes('cooldown'));

    // Successful restore clears crash window
    watchdog.recordRestoreOutcome(CLI_EXIT_CODES.EXIT_OK, true);
    assert.equal(watchdog.getRestartsInWindow(), 0);
  });
});
