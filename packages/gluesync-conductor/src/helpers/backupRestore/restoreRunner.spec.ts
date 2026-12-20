import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildRestoreCmd,
  buildRestoreEnv,
  decodeDockerLogPayload,
  parseRestoreJsonFromLogs,
  pruneAsideDirectories,
  runContainerRestore,
  runSwarmRestore,
  validateRecoveryKeyFile,
} from './restoreRunner';
import createRestoreLock from './restoreLock';
import { exitRestoreBlocking } from './restoreBlocker';
import {
  CLI_EXIT_CODES,
  RECOVERY_KEY_MOUNT_LINUX,
  RECOVERY_KEY_MOUNT_WINDOWS,
} from './backupRestore.model';

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const makeMultiplexedFrame = (streamType: number, text: string): Buffer => {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
};

describe('restoreRunner', () => {
  afterEach(() => {
    exitRestoreBlocking();
  });

  it('validates recovery key file permissions on Linux (0600 ok, 0644 rejected) and skips POSIX check on Windows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-key-val-'));
    const keyFile = join(dir, 'recovery.key');
    try {
      assert.equal(
        (await validateRecoveryKeyFile(keyFile, false)).ready,
        false,
      );

      await writeFile(keyFile, 'GSRK1-TESTKEYVALUE\n', 'utf8');
      await chmod(keyFile, 0o644);
      assert.equal(
        (await validateRecoveryKeyFile(keyFile, false)).ready,
        false,
      );
      assert.equal((await validateRecoveryKeyFile(keyFile, true)).ready, true);

      await chmod(keyFile, 0o600);
      assert.equal((await validateRecoveryKeyFile(keyFile, false)).ready, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('builds Linux ./entrypoint.sh Cmd and Windows direct --restore-backup Cmd with replay guards and omits --reset-oneglue', () => {
    const linuxCmd = buildRestoreCmd({
      downloadUrl: 'https://s3.example.com/bak.gsbk?sig=1',
      isWindows: false,
      expectedKeyId: '0123456789abcdef',
      expectedSiteId: 'site-1',
      minCreatedAt: '2026-12-01T00:00:00Z',
      expectedVersion: '2.3.4',
      failOnStackError: true,
    });
    assert.equal(linuxCmd[0], './entrypoint.sh');
    assert.ok(linuxCmd.includes('--recovery-key-file'));
    assert.ok(linuxCmd.includes(RECOVERY_KEY_MOUNT_LINUX));
    assert.ok(linuxCmd.includes('--expected-site-id'));
    assert.ok(linuxCmd.includes('site-1'));
    assert.ok(linuxCmd.includes('--min-created-at'));
    assert.ok(linuxCmd.includes('--fail-on-stack-error'));
    assert.ok(!linuxCmd.includes('--reset-oneglue'));

    const winCmd = buildRestoreCmd({
      downloadUrl: 'https://s3.example.com/bak.gsbk?sig=1',
      isWindows: true,
    });
    assert.equal(winCmd[0], '--restore-backup');
    assert.ok(!winCmd.includes('pwsh'));
    assert.ok(!winCmd.includes('./entrypoint.ps1'));
    assert.ok(winCmd.includes(RECOVERY_KEY_MOUNT_WINDOWS));
    assert.ok(!winCmd.includes('--reset-oneglue'));
  });

  it('strips GS_RESTORE_RECOVERY_KEY from container Env while preserving runtime vars', () => {
    const env = buildRestoreEnv(
      [
        'DATA_DIR=/data',
        'GS_RESTORE_RECOVERY_KEY=GSRK1-SHOULD-NEVER-APPEAR',
        'HTTPS_PROXY=http://proxy:8080',
        'SECRET_OTHER=ignore',
      ],
      false,
    );
    assert.ok(env.includes('DATA_DIR=/data'));
    assert.ok(env.includes('HTTPS_PROXY=http://proxy:8080'));
    assert.ok(env.includes('GLUESYNC_STACK_DIR=/opt/gluesync/stack'));
    assert.ok(!env.some(e => e.includes('GS_RESTORE_RECOVERY_KEY')));
    assert.ok(!env.some(e => e.includes('GSRK1-')));
  });

  it('parses GS_RESTORE_JSON sentinel from multiplexed Docker logs with entrypoint noise', () => {
    const payload = Buffer.concat([
      makeMultiplexedFrame(2, 'startup-entrypoint: adjusting permissions\n'),
      makeMultiplexedFrame(
        1,
        'GS_RESTORE_JSON:{"ok":true,"mode":"restore","exitCode":0,"filesPlaced":4,"chronosRestored":true,"stackErrors":[],"resync":[{"entityName":"orders"}]}\n',
      ),
    ]);
    const report = parseRestoreJsonFromLogs(payload, 0);
    assert.equal(report.ok, true);
    assert.equal(report.filesPlaced, 4);
    assert.equal(report.chronosRestored, true);
    assert.equal(report.resync?.length, 1);

    const fallback = parseRestoreJsonFromLogs(
      'no sentinel here',
      CLI_EXIT_CODES.EXIT_BAD_KEY,
    );
    assert.equal(fallback.ok, false);
    assert.equal(fallback.errorCode, 'BAD_KEY');
  });

  it('prunes old asideDirectory snapshots keeping the newest keepCount', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-aside-prune-'));
    try {
      const d1 = join(dir, 'backup-restore-aside-20260101');
      const d2 = join(dir, 'backup-restore-aside-20260201');
      const d3 = join(dir, 'backup-restore-aside-20260301');
      const keep = join(dir, 'unrelated-dir');
      await Promise.all([mkdir(d1), mkdir(d2), mkdir(d3), mkdir(keep)]);
      await utimes(d1, new Date(1000), new Date(1000));
      await utimes(d2, new Date(2000), new Date(2000));
      await utimes(d3, new Date(3000), new Date(3000));

      const pruned = await pruneAsideDirectories(dir, 2, silentLogger);
      assert.deepEqual(pruned, [d1]);
      const remaining = (await readdir(dir)).sort();
      assert.deepEqual(remaining, [
        'backup-restore-aside-20260201',
        'backup-restore-aside-20260301',
        'unrelated-dir',
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('runs Docker/Podman container restore with RO key bind mount, no key in Env, and cleans up ephemeral container', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-docker-restore-'));
    const keyFile = join(dir, 'recovery.key');
    await writeFile(keyFile, 'GSRK1-LOCAL-KEY\n', 'utf8');
    await chmod(keyFile, 0o600);

    const events: string[] = [];
    let createdContainerOpts: any = null;
    const runningMap = new Map<string, boolean>([
      ['ch-1', true],
      ['chronos-1', true],
    ]);

    const mockDocker = {
      listContainers: async () => [
        {
          Id: 'ch-1',
          Names: ['/gluesync-core-hub'],
          Image: 'molo17/gluesync-core-hub:2.3.4',
          Labels: { 'com.molo17.conductor.type': 'core-hub' },
        },
        {
          Id: 'chronos-1',
          Names: ['/gluesync-chronos'],
          Image: 'molo17/gluesync-chronos:2.3.4',
          Labels: { 'com.molo17.conductor.type': 'module' },
        },
      ],
      getContainer: (id: string) => ({
        inspect: async () => ({
          Id: id,
          State: { Running: runningMap.get(id) ?? false },
          Config: {
            Image: 'molo17/gluesync-core-hub:2.3.4',
            Env: [
              'DATA_DIR=/opt/gluesync/data',
              'GS_RESTORE_RECOVERY_KEY=GSRK1-MUST-BE-STRIPPED',
            ],
          },
          HostConfig: {
            Binds: [
              '/host/data:/opt/gluesync/data',
              '/host/stack:/opt/gluesync/stack',
            ],
          },
        }),
        stop: async () => {
          events.push(`stop:${id}`);
          runningMap.set(id, false);
        },
        start: async () => {
          events.push(`start:${id}`);
          runningMap.set(id, true);
        },
        remove: async () => {
          events.push(`remove:${id}`);
        },
      }),
      createContainer: async (opts: any) => {
        createdContainerOpts = opts;
        events.push('create:ephemeral');
        return {
          id: 'eph-1',
          start: async () => {
            events.push('start:eph-1');
          },
          wait: async () => ({ StatusCode: 0 }),
          logs: async () =>
            Buffer.from(
              'GS_RESTORE_JSON:{"ok":true,"mode":"restore","exitCode":0,"filesPlaced":3,"chronosRestored":true}\n',
              'utf8',
            ),
        };
      },
    };

    try {
      const lock = createRestoreLock(dir, { logger: silentLogger });
      const result = await runContainerRestore(
        mockDocker as any,
        lock,
        {
          runId: 'run-docker-1',
          downloadUrl: 'https://s3.example.com/bak.gsbk?sig=xyz',
          recoveryKeyFile: keyFile,
          isWindows: false,
          expectedKeyId: '0123456789abcdef',
          expectedSiteId: 'site-1',
          minCreatedAt: '2026-12-01T00:00:00Z',
          stabilityWindowMs: 0,
          drainPipelines: async () => {
            events.push('drain');
          },
        },
        silentLogger,
      );

      assert.equal(result.report.ok, true);
      assert.equal(result.report.chronosRestored, true);
      assert.equal(createdContainerOpts.Cmd[0], './entrypoint.sh');
      assert.ok(
        createdContainerOpts.HostConfig.Binds.includes(
          `${keyFile}:${RECOVERY_KEY_MOUNT_LINUX}:ro`,
        ),
      );
      assert.ok(
        !createdContainerOpts.Env.some((e: string) =>
          e.includes('GS_RESTORE_RECOVERY_KEY'),
        ),
      );
      assert.ok(events.includes('drain'));
      assert.ok(events.includes('stop:ch-1'));
      assert.ok(events.includes('stop:chronos-1'));
      assert.ok(events.includes('remove:eph-1'));
      assert.ok(events.includes('start:ch-1'));
      assert.ok(events.includes('start:chronos-1'));
      assert.equal(await lock.isLocked(), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('runs Swarm restore via a node-pinned one-shot Swarm service (RestartPolicy: none) and removes it in finally', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-swarm-restore-'));
    const keyFile = join(dir, 'recovery.key');
    await writeFile(keyFile, 'GSRK1-SWARM-KEY\n', 'utf8');
    await chmod(keyFile, 0o600);

    let createdServiceSpec: any = null;
    const removedServices: string[] = [];
    const replicaState = new Map<string, number>([
      ['gluesync_core-hub', 1],
      ['gluesync_chronos', 1],
    ]);

    const mockDocker = {
      listServices: async () => [
        {
          ID: 'svc-ch',
          Spec: {
            Name: 'gluesync_core-hub',
            Labels: {
              'com.docker.stack.namespace': 'gluesync',
              'com.molo17.conductor.type': 'core-hub',
            },
            TaskTemplate: {
              ContainerSpec: {
                Image: 'molo17/gluesync-core-hub:2.3.4',
                Env: ['DATA_DIR=/opt/gluesync/data'],
                Mounts: [
                  {
                    Type: 'volume',
                    Source: 'gluesync_corehub_data',
                    Target: '/opt/gluesync/data',
                  },
                ],
              },
            },
            Mode: {
              Replicated: { Replicas: replicaState.get('gluesync_core-hub') },
            },
          },
        },
        {
          ID: 'svc-chronos',
          Spec: {
            Name: 'gluesync_chronos',
            Labels: {
              'com.docker.stack.namespace': 'gluesync',
              'com.molo17.conductor.type': 'module',
            },
            TaskTemplate: {
              ContainerSpec: { Image: 'molo17/gluesync-chronos:2.3.4' },
            },
            Mode: {
              Replicated: { Replicas: replicaState.get('gluesync_chronos') },
            },
          },
        },
      ],
      getService: (nameOrId: string) => ({
        inspect: async () => ({
          ID: nameOrId,
          Version: { Index: 1 },
          Spec: {
            Name: nameOrId,
            TaskTemplate: {
              ContainerSpec: {
                Image: 'molo17/gluesync-core-hub:2.3.4',
                Env: ['DATA_DIR=/opt/gluesync/data'],
                Mounts: [
                  {
                    Type: 'volume',
                    Source: 'gluesync_corehub_data',
                    Target: '/opt/gluesync/data',
                  },
                ],
              },
            },
            Mode: {
              Replicated: { Replicas: replicaState.get(nameOrId) ?? 1 },
            },
          },
          UpdateStatus: { State: 'completed' },
        }),
        update: async (spec: any) => {
          const body =
            (Reflect.get(spec, '_body') as typeof spec | undefined) ?? spec;
          replicaState.set(nameOrId, body.Mode?.Replicated?.Replicas ?? 0);
        },
        logs: async () =>
          Buffer.from(
            'GS_RESTORE_JSON:{"ok":true,"mode":"restore","exitCode":0,"filesPlaced":2,"chronosRestored":true}\n',
            'utf8',
          ),
        remove: async () => {
          removedServices.push(nameOrId);
        },
      }),
      listTasks: async (opts: any) => {
        const svc = opts?.filters?.service?.[0];
        if (svc === 'gluesync_core-hub') {
          const replicas = replicaState.get('gluesync_core-hub') ?? 0;
          return replicas > 0
            ? [
                {
                  ID: 'task-ch-1',
                  NodeID: 'worker-node-7',
                  DesiredState: 'running',
                  Spec: {
                    ContainerSpec: { Image: 'molo17/gluesync-core-hub:2.3.4' },
                  },
                  Status: { State: 'running' },
                },
              ]
            : [];
        }
        if (svc === 'gluesync_chronos') {
          return [];
        }
        return [
          {
            ID: 'task-restore-1',
            NodeID: 'worker-node-7',
            Status: { State: 'complete', ContainerStatus: { ExitCode: 0 } },
          },
        ];
      },
      createService: async (spec: any) => {
        createdServiceSpec = spec;
        return { id: 'svc-restore-1' };
      },
    };

    try {
      const lock = createRestoreLock(dir, { logger: silentLogger });
      const res = await runSwarmRestore(
        mockDocker as any,
        {
          mode: 'swarm',
          namespace: 'gluesync',
          isManager: true,
          selfService: 'gluesync-conductor',
        },
        lock,
        {
          runId: 'run-swarm-1',
          downloadUrl: 'https://s3.example.com/bak.gsbk?sig=xyz',
          recoveryKeyFile: keyFile,
          isWindows: false,
          expectedSiteId: 'site-swarm',
        },
        silentLogger,
      );

      assert.equal(res.report.ok, true);
      assert.equal(
        createdServiceSpec.TaskTemplate.RestartPolicy.Condition,
        'none',
      );
      assert.deepEqual(createdServiceSpec.TaskTemplate.Placement.Constraints, [
        'node.id == worker-node-7',
      ]);
      assert.ok(
        createdServiceSpec.TaskTemplate.ContainerSpec.Mounts.some(
          (m: any) =>
            m.Source === keyFile &&
            m.Target === RECOVERY_KEY_MOUNT_LINUX &&
            m.ReadOnly === true,
        ),
      );
      assert.deepEqual(removedServices, ['svc-restore-1']);
      assert.equal(replicaState.get('gluesync_core-hub'), 1);
      assert.equal(replicaState.get('gluesync_chronos'), 1);
      assert.equal(await lock.isLocked(), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('covers key validation edge cases, log decoder fallbacks, and all exit code mappings', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-rn-edge-'));
    const emptyFile = join(dir, 'empty.key');
    try {
      assert.equal((await validateRecoveryKeyFile('', false)).ready, false);
      assert.equal((await validateRecoveryKeyFile(dir, false)).ready, false);
      await writeFile(emptyFile, '', 'utf8');
      assert.equal(
        (await validateRecoveryKeyFile(emptyFile, false)).ready,
        false,
      );

      assert.equal(decodeDockerLogPayload('plain-str'), 'plain-str');
      assert.equal(decodeDockerLogPayload(Buffer.from('hi')), 'hi');
      assert.equal(
        decodeDockerLogPayload(Buffer.from('not multiplexed buffer text')),
        'not multiplexed buffer text',
      );

      assert.equal(
        parseRestoreJsonFromLogs(
          'GS_RESTORE_JSON:{bad',
          CLI_EXIT_CODES.EXIT_INCOMPATIBLE,
        ).errorCode,
        'INCOMPATIBLE',
      );
      assert.equal(
        parseRestoreJsonFromLogs('', CLI_EXIT_CODES.EXIT_CORRUPT_BUNDLE)
          .errorCode,
        'CORRUPT_BUNDLE',
      );
      assert.equal(
        parseRestoreJsonFromLogs('', CLI_EXIT_CODES.EXIT_TARGET_BUSY).errorCode,
        'TARGET_BUSY',
      );
      assert.equal(
        parseRestoreJsonFromLogs('', CLI_EXIT_CODES.EXIT_USAGE).errorCode,
        'USAGE',
      );
      assert.equal(
        parseRestoreJsonFromLogs('', CLI_EXIT_CODES.EXIT_FAILURE).errorCode,
        'FAILURE',
      );
      assert.equal(
        parseRestoreJsonFromLogs('', CLI_EXIT_CODES.EXIT_OK).ok,
        true,
      );

      // Non-existent aside directory returns []
      assert.deepEqual(
        await pruneAsideDirectories(join(dir, 'nope'), 2, silentLogger),
        [],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects missing Core Hub container or missing Swarm service and releases lock cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-rn-missing-'));
    const keyFile = join(dir, 'recovery.key');
    await writeFile(keyFile, 'GSRK1-KEY\n', 'utf8');
    await chmod(keyFile, 0o600);

    try {
      const lock = createRestoreLock(dir, { logger: silentLogger });
      await assert.rejects(() =>
        runContainerRestore(
          { listContainers: async () => [] } as any,
          lock,
          {
            runId: 'run-missing-ch',
            downloadUrl: 'https://s3.example.com/a.gsbk',
            recoveryKeyFile: keyFile,
            isWindows: false,
          },
          silentLogger,
        ),
      );
      assert.equal(await lock.isLocked(), false);

      await assert.rejects(() =>
        runSwarmRestore(
          { listServices: async () => [] } as any,
          {
            mode: 'swarm',
            namespace: 'gluesync',
            isManager: true,
            selfService: 'gluesync-conductor',
          },
          lock,
          {
            runId: 'run-missing-swarm',
            downloadUrl: 'https://s3.example.com/a.gsbk',
            recoveryKeyFile: keyFile,
            isWindows: false,
          },
          silentLogger,
        ),
      );
      assert.equal(await lock.isLocked(), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
