import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fastify from 'fastify';

import setupBackupRestore from './registerBackupRestore';

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

describe('setupBackupRestore', () => {
  it('registers restoreBlocker + GET /backup-restore/status, starts for orchestrator, and stops on server close', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-setup-br-'));
    const server = fastify();
    try {
      const handle = await setupBackupRestore(server, {
        docker: { listContainers: async () => [] } as any,
        rootPath: dir,
        isContainerActionRunning: () => false,
        logger: silentLogger,
      });
      await server.ready();

      const res = await server.inject({
        method: 'GET',
        url: '/backup-restore/status',
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().success, true);
      assert.equal(res.json().data.enabled, false);

      await handle.startForOrchestrator(null);
      handle.stop();
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
