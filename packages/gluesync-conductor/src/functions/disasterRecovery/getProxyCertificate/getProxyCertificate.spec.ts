/* eslint-disable functional/immutable-data, functional/prefer-immutable-types -- fake Fastify objects and recorders for the test */
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import fastify from 'fastify';

import errorHandlerPlugin from '../../../plugins/errorHandlerPlugin';
import loadWithStubs from '../../../testing/loadWithStubs';
import type { DisasterRecoveryHandler } from '../disasterRecovery.model';

const here = (p: string): string => path.resolve(__dirname, p);
const helper = (p: string): string =>
  path.resolve(__dirname, '../../../helpers', p);

const STATE = {
  certificate: null,
  automatic: true,
  canGenerate: false,
  reason: 'why',
  warnings: [],
};

type Setup = {
  mode?: 'compose' | 'swarm' | null;
  inspectError?: unknown;
};

const build = async (setup: Setup = {}) => {
  const inspected: Array<{ compose: unknown; mode: string }> = [];
  const handler = loadWithStubs<{ default: DisasterRecoveryHandler }>(
    here('./getProxyCertificate'),
    {
      [helper('orchestrator/getOrchestrator/getOrchestrator')]: {
        getDecidedOrchestrator: async () =>
          setup.mode === null ? undefined : { mode: setup.mode ?? 'compose' },
      },
      [helper('composeFile/readComposeFile/readComposeFile')]: {
        readComposeFile: async () => ({ services: { proxy: {} } }),
      },
      [helper('proxyCertificate/proxyCertificate')]: {
        inspectProxyCertificate: async (compose: unknown, mode: string) => {
          inspected.push({ compose, mode });
          if (setup.inspectError) {
            throw setup.inspectError;
          }
          return STATE;
        },
      },
    },
  ).default;
  const app = fastify();

  await app.register(errorHandlerPlugin);
  app.decorate('docker', { getter: () => ({}) } as never);
  app.get('/disaster-recovery/proxy-certificate', handler);
  await app.ready();

  const get = () =>
    app.inject({ method: 'GET', url: '/disaster-recovery/proxy-certificate' });

  return { app, get, inspected };
};

describe('getProxyCertificate', () => {
  it('answers what the proxy of a Compose site serves, from its compose file', async () => {
    const { app, get, inspected } = await build();

    const res = await get();

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { success: true, data: STATE });
    assert.deepEqual(inspected, [
      { compose: { services: { proxy: {} } }, mode: 'compose' },
    ]);
    await app.close();
  });

  it('reads no compose file on Swarm', async () => {
    const { app, get, inspected } = await build({ mode: 'swarm' });

    assert.equal((await get()).statusCode, 200);
    assert.deepEqual(inspected, [{ compose: {}, mode: 'swarm' }]);
    await app.close();
  });

  it('answers 503 while the orchestrator is not known', async () => {
    const { app, get, inspected } = await build({ mode: null });

    assert.equal((await get()).statusCode, 503);
    assert.deepEqual(inspected, []);
    await app.close();
  });

  it('answers 500 with what failed', async () => {
    const { app, get } = await build({ inspectError: new Error('boom') });

    const res = await get();

    assert.equal(res.statusCode, 500);
    assert.equal(
      res.json().error,
      'Failed to read the certificate of the reverse proxy',
    );
    await app.close();
  });
});
