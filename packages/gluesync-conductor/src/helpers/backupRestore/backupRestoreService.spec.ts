import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import createBackupRestoreService from './backupRestoreService';
import { loadBackupRestoreConfig } from './backupRestore.model';
import { exitRestoreBlocking } from './restoreBlocker';

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

const createMockDocker = () => {
  const running = new Map<string, boolean>([['ch-1', false]]);
  return {
    listContainers: async () => [
      {
        Id: 'ch-1',
        Names: ['/gluesync-core-hub'],
        Image: 'molo17/gluesync-core-hub:2.3.4',
        State: running.get('ch-1') ? 'running' : 'exited',
        Labels: { 'com.molo17.conductor.type': 'core-hub' },
      },
    ],
    getContainer: (id: string) => ({
      inspect: async () => ({
        Id: id,
        State: {
          Running: running.get(id) ?? false,
          ExitCode: 1,
          OOMKilled: false,
        },
        Config: { Image: 'molo17/gluesync-core-hub:2.3.4', Env: [] },
        HostConfig: { Binds: ['/data:/opt/gluesync/data'] },
      }),
      stop: async () => {
        running.set(id, false);
      },
      start: async () => {
        running.set(id, true);
      },
      remove: async () => undefined,
    }),
    createContainer: async () => ({
      id: 'eph-svc-1',
      start: async () => undefined,
      wait: async () => ({ StatusCode: 0 }),
      logs: async () =>
        Buffer.from(
          'GS_RESTORE_JSON:{"ok":true,"mode":"restore","exitCode":0,"filesPlaced":2,"chronosRestored":true}\n',
          'utf8',
        ),
    }),
  };
};

describe('backupRestoreService', () => {
  afterEach(() => {
    exitRestoreBlocking();
  });

  it('executes Flow A poll -> claim -> restore -> complete and reports status', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-br-svc-'));
    const keyFile = join(dir, 'recovery.key');
    await writeFile(keyFile, 'GSRK1-SVC-KEY\n', 'utf8');
    await chmod(keyFile, 0o600);

    const completed: unknown[] = [];
    const mockClient = {
      hasSupervisorToken: async () => true,
      readSupervisorToken: async () => 'tok',
      enrollFromFileIfNeeded: async () => null,
      enroll: async () => ({
        supervisorId: 's1',
        supervisorToken: 'tok',
        siteId: 'site-1',
      }),
      sendHeartbeat: async () => undefined,
      pollNextCommand: async () => ({ runId: 'run-a1', backupId: 'bak-1' }),
      claimRestoreRun: async (runId: string) => ({
        runId,
        backupId: 'bak-1',
        downloadUrl: 'https://s3.example.com/bak-1.gsbk?sig=1',
        expectedSiteId: 'site-1',
      }),
      requestAutoRestore: async () => null,
      requestRollbackRestore: async () => ({
        runId: 'run-rb-1',
        backupId: 'bak-pre',
        downloadUrl: 'https://s3.example.com/bak-pre.gsbk?sig=2',
      }),
      completeRestoreRun: async (runId: string, payload: unknown) => {
        completed.push({ runId, payload });
      },
    };

    try {
      const config = loadBackupRestoreConfig(dir, {
        BACKUP_RESTORE_ENABLED: 'true',
        ONEGLUE_API_URL: 'https://oneglue.example.com',
        GS_RESTORE_RECOVERY_KEY_FILE: keyFile,
        BACKUP_RESTORE_STABILITY_WINDOW_MS: '0',
      });

      const svc = createBackupRestoreService({
        docker: createMockDocker() as any,
        config,
        supervisorClient: mockClient,
        logger: silentLogger,
      });

      await svc.pollOnce();
      assert.equal(completed.length, 1);

      const status = await svc.getStatus();
      assert.equal(status.enabled, true);
      assert.equal(status.keyFileReady, true);
      assert.equal(status.lastRun?.runId, 'run-a1');
      assert.equal(status.lastRun?.status, 'succeeded');

      // Flow C rollback
      const rb = await svc.executePreUpgradeRollback({
        preUpgradeBackupId: 'bak-pre',
        updateRunId: 'upd-99',
        previousImage: 'molo17/gluesync-core-hub:2.3.3',
      });
      assert.equal(rb.report.ok, true);
      assert.equal(completed.length, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('Flow B ignores OOMKill (137) and triggers auto-restore on 5 DB crashes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-br-flowb-'));
    const keyFile = join(dir, 'recovery.key');
    await writeFile(keyFile, 'GSRK1-FLOWB-KEY\n', 'utf8');
    await chmod(keyFile, 0o600);

    let autoRequests = 0;
    const mockClient = {
      hasSupervisorToken: async () => true,
      readSupervisorToken: async () => 'tok',
      enrollFromFileIfNeeded: async () => null,
      enroll: async () => ({
        supervisorId: 's1',
        supervisorToken: 'tok',
        siteId: 'site-1',
      }),
      sendHeartbeat: async () => undefined,
      pollNextCommand: async () => null,
      claimRestoreRun: async () => {
        throw new Error('unused');
      },
      requestAutoRestore: async () => {
        autoRequests += 1;
        return {
          runId: 'run-b1',
          backupId: 'bak-latest',
          downloadUrl: 'https://s3.example.com/bak-latest.gsbk?sig=3',
        };
      },
      requestRollbackRestore: async () => {
        throw new Error('unused');
      },
      completeRestoreRun: async () => undefined,
    };

    try {
      const config = loadBackupRestoreConfig(dir, {
        BACKUP_RESTORE_ENABLED: 'true',
        BACKUP_RESTORE_AUTO_ENABLED: 'true',
        ONEGLUE_API_URL: 'https://oneglue.example.com',
        GS_RESTORE_RECOVERY_KEY_FILE: keyFile,
        BACKUP_RESTORE_MIN_CRASH_RESTARTS: '5',
        BACKUP_RESTORE_STABILITY_WINDOW_MS: '0',
      });

      const svc = createBackupRestoreService({
        docker: createMockDocker() as any,
        config,
        supervisorClient: mockClient,
        logger: silentLogger,
      });

      // OOMKill 137 must NOT trigger
      await Array.from({ length: 6 }).reduce<Promise<void>>(async acc => {
        await acc;
        const triggered = await svc.evaluateCrashSample({
          exitCode: 137,
          oomKilled: true,
        });
        assert.equal(triggered, false);
      }, Promise.resolve());
      assert.equal(autoRequests, 0);

      // 5 SQLite corruption crashes trigger exactly once
      const lastTriggered = await Array.from({ length: 5 }).reduce<
        Promise<boolean>
      >(async acc => {
        await acc;
        return svc.evaluateCrashSample({
          exitCode: 1,
          oomKilled: false,
          recentLogs: 'SQLITE_CORRUPT: database disk image is malformed',
        });
      }, Promise.resolve(false));
      assert.equal(lastTriggered, true);
      assert.equal(autoRequests, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
