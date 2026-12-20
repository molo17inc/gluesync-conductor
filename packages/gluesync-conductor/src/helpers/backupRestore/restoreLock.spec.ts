import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import createRestoreLock, {
  defaultIsPidAlive,
  RestoreLockHeldError,
} from './restoreLock';

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

describe('restoreLock', () => {
  it('acquires, updates, reads, and releases .restore-lock.json atomically', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-restore-lock-'));
    try {
      const lock = createRestoreLock(dir, { pid: 4242, logger: silentLogger });
      assert.equal(await lock.isLocked(), false);

      const acquired = await lock.acquire({
        runId: 'run-1',
        phase: 'claiming',
      });
      assert.equal(acquired.runId, 'run-1');
      assert.equal(acquired.pid, 4242);
      assert.equal(await lock.isLocked(), true);

      await assert.rejects(
        () => lock.acquire({ runId: 'run-2' }),
        err =>
          err instanceof RestoreLockHeldError &&
          err.existingLock?.runId === 'run-1',
      );

      const updated = await lock.update({
        phase: 'restoring',
        containerId: 'ephemeral-123',
      });
      assert.equal(updated?.phase, 'restoring');
      assert.equal(updated?.containerId, 'ephemeral-123');

      // Wrong runId does not release
      assert.equal(await lock.release('run-other'), false);
      assert.equal(await lock.isLocked(), true);

      // Matching runId releases
      assert.equal(await lock.release('run-1'), true);
      assert.equal(await lock.isLocked(), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('recovers stale lock when owning PID is dead and cleans up leftover container/service', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-restore-stale-'));
    try {
      const lock = createRestoreLock(dir, { pid: 99999, logger: silentLogger });
      await lock.acquire({
        runId: 'run-crashed',
        phase: 'restoring',
        containerId: 'leftover-c1',
        swarmServiceId: 'leftover-s1',
      });

      const cleaned: string[] = [];
      const res = await lock.recoverStaleLock({
        staleMs: 60_000,
        isPidAlive: () => false,
        isContainerRunning: async () => false,
        cleanupContainer: async id => {
          cleaned.push(`container:${id}`);
        },
        isSwarmServiceActive: async () => false,
        cleanupSwarmService: async id => {
          cleaned.push(`service:${id}`);
        },
        logger: silentLogger,
      });

      assert.equal(res.recovered, true);
      assert.equal(res.reason, 'owner_dead');
      assert.deepEqual(cleaned, [
        'container:leftover-c1',
        'service:leftover-s1',
      ]);
      assert.equal(await lock.isLocked(), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not recover an active non-expired lock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-restore-active-'));
    try {
      const nowMs = Date.now();
      const lock = createRestoreLock(dir, {
        pid: 1234,
        now: () => new Date(nowMs),
        logger: silentLogger,
      });
      await lock.acquire({ runId: 'run-live', phase: 'restoring' });

      const res = await lock.recoverStaleLock({
        staleMs: 60_000,
        now: () => nowMs + 5_000,
        isPidAlive: () => true,
        logger: silentLogger,
      });

      assert.equal(res.recovered, false);
      assert.equal(await lock.isLocked(), true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('removes a corrupt lock file on startup recovery', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-restore-corrupt-'));
    try {
      const lock = createRestoreLock(dir, { logger: silentLogger });
      await writeFile(lock.lockPath, '{not-valid-json', 'utf8');

      const res = await lock.recoverStaleLock({
        staleMs: 60_000,
        logger: silentLogger,
      });
      assert.equal(res.recovered, true);
      assert.equal(res.reason, 'corrupt_lock_file');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('checks defaultIsPidAlive, recovers expired locks, and handles update/release when unlocked', async () => {
    assert.equal(defaultIsPidAlive(process.pid), true);
    assert.equal(defaultIsPidAlive(-1), false);
    assert.equal(defaultIsPidAlive(999_999_999), false);

    const dir = await mkdtemp(join(tmpdir(), 'gs-restore-expired-'));
    try {
      const startMs = 1_000_000;
      const lock = createRestoreLock(dir, {
        pid: process.pid,
        now: () => new Date(startMs),
        logger: silentLogger,
      });

      assert.equal(await lock.update({ phase: 'restoring' }), null);
      assert.equal(await lock.release(), false);

      await lock.acquire({
        runId: 'run-exp',
        phase: 'restoring',
        containerId: 'c-exp',
        swarmServiceId: 's-exp',
      });

      const res = await lock.recoverStaleLock({
        staleMs: 10_000,
        now: () => startMs + 20_000,
        isPidAlive: () => true,
        cleanupContainer: async () => {
          throw new Error('already gone');
        },
        cleanupSwarmService: async () => {
          throw new Error('already gone');
        },
        logger: silentLogger,
      });
      assert.equal(res.recovered, true);
      assert.equal(res.reason, 'lock_expired');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
