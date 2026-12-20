import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fastify from 'fastify';

import restoreBlockerPlugin from './restoreBlocker';
import backupRestoreRoutes from '../routes/backupRestore';
import {
  enterRestoreBlocking,
  exitRestoreBlocking,
} from '../helpers/backupRestore/restoreBlocker';
import createRestoreLock from '../helpers/backupRestore/restoreLock';
import { isUpdateMode } from './apiBlockerAsUpdating';
import updateModeEmitter from './updateModeEmitter';

describe('restoreBlocker plugin & GET /backup-restore/status', () => {
  afterEach(() => {
    exitRestoreBlocking();
  });

  it('blocks POST /containers and update routes with 503 while allowing GET /health and GET /backup-restore/status, without triggering apiBlockerAsUpdating', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-restore-blocker-'));
    let updateModeEvents = 0;
    const onUpdateMode = (): void => {
      updateModeEvents += 1;
    };
    updateModeEmitter.on('updateModeEnabled', onUpdateMode);

    const server = fastify();
    try {
      const lockManager = createRestoreLock(dir);
      await server.register(restoreBlockerPlugin, { lockManager });

      server.get('/health', async () => ({ success: true, data: 'OK' }));
      server.post('/containers', async () => ({ success: true }));
      server.post('/services/update', async () => ({ success: true }));

      await server.register(backupRestoreRoutes, {
        getStatus: async () => ({
          enabled: true,
          enrolled: true,
          autoRestoreEnabled: false,
          phase: 'restoring',
          lockActive: true,
          activeRunId: 'run-42',
          lockStartedAt: '2026-12-20T16:00:00.000Z',
          keyFileReady: true,
          circuitBreaker: {
            tripped: false,
            reason: null,
            trippedAt: null,
            lastAutoRestoreAt: null,
            attemptsIn24h: 0,
          },
          lastRun: null,
        }),
      });

      await server.ready();

      // Before restore: POST /containers passes
      const beforeRes = await server.inject({
        method: 'POST',
        url: '/containers',
      });
      assert.equal(beforeRes.statusCode, 200);

      // Activate restore blocking
      enterRestoreBlocking({
        runId: 'run-42',
        phase: 'restoring',
        startedAt: '2026-12-20T16:00:00.000Z',
      });

      // apiBlockerAsUpdating must NOT be touched
      assert.equal(isUpdateMode(), false);
      assert.equal(updateModeEvents, 0);

      // POST /containers MUST be blocked with 503 (unlike apiBlockerAsUpdating!)
      const containersRes = await server.inject({
        method: 'POST',
        url: '/containers',
      });
      assert.equal(containersRes.statusCode, 503);
      assert.equal(containersRes.headers['retry-after'], '30');
      assert.equal(containersRes.json().restore.runId, 'run-42');

      // Update routes MUST be blocked with 503
      const updateRes = await server.inject({
        method: 'POST',
        url: '/services/update',
      });
      assert.equal(updateRes.statusCode, 503);

      // GET /health MUST stay open
      const healthRes = await server.inject({
        method: 'GET',
        url: '/health',
      });
      assert.equal(healthRes.statusCode, 200);

      // GET /backup-restore/status MUST stay open
      const statusRes = await server.inject({
        method: 'GET',
        url: '/backup-restore/status',
      });
      assert.equal(statusRes.statusCode, 200);
      assert.equal(statusRes.json().data.keyFileReady, true);
      assert.equal(statusRes.json().data.activeRunId, 'run-42');

      // Local HTTP POST trigger routes must NOT exist (blocked 503 during restore, 404 when idle)
      exitRestoreBlocking();
      const postTrigger = await server.inject({
        method: 'POST',
        url: '/backup-restore/trigger',
      });
      assert.equal(postTrigger.statusCode, 404);
    } finally {
      updateModeEmitter.off('updateModeEnabled', onUpdateMode);
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('also blocks requests when .restore-lock.json exists on disk even without in-memory flag', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gs-restore-disklock-'));
    const server = fastify();
    try {
      const lockManager = createRestoreLock(dir);
      await lockManager.acquire({ runId: 'disk-run-1', phase: 'stopping' });

      await server.register(restoreBlockerPlugin, { lockManager });
      server.post('/containers', async () => ({ success: true }));
      await server.ready();

      const res = await server.inject({
        method: 'POST',
        url: '/containers',
      });
      assert.equal(res.statusCode, 503);
      assert.equal(res.json().restore.runId, 'disk-run-1');
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
