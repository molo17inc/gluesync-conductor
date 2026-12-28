import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import fastify, { type FastifyPluginAsync } from 'fastify';

import loadWithStubs from '../testing/loadWithStubs';

type Subject = Readonly<{ default: FastifyPluginAsync }>;

const build = async (outcome: 'settled' | 'docker-unavailable') => {
  const asked = { n: 0 };
  const warnings: string[] = [];
  const subject = loadWithStubs<Subject>(
    path.resolve(__dirname, './basePathGuard'),
    {
      [path.resolve(
        __dirname,
        '../helpers/resolveHostBasePath/resolveHostBasePath',
      )]: {
        ensureHostBasePath: async () => {
          asked.n += 1;
          return outcome;
        },
      },
      [path.resolve(__dirname, '../utils/logger')]: {
        getLogger: () => ({
          warn: (...args: unknown[]) => {
            warnings.push(args.filter(a => typeof a === 'string').join(' '));
          },
        }),
      },
    },
  );
  const app = fastify();
  app.decorate('docker', {} as any);
  await app.register(subject.default);
  const ok = async () => ({ ok: true });
  app.get('/containers', ok);
  app.post('/containers', ok);
  app.put('/services', ok);
  app.post('/migrate-to-two', ok);
  app.post('/disaster-recovery/setup/first', ok);
  app.put('/env/legacy-update', ok);
  app.post('/collect-logs', ok);
  app.put('/update-channels', ok);
  await app.ready();

  return { app, asked, warnings };
};

describe('basePathGuard', () => {
  it('lets an operation through once BASE_PATH is final', async () => {
    const { app, asked } = await build('settled');

    const response = await app.inject({ method: 'POST', url: '/containers' });

    assert.equal(response.statusCode, 200);
    assert.equal(asked.n, 1);
    await app.close();
  });

  it('refuses every operation that binds host paths while BASE_PATH is not final', async () => {
    const { app, warnings } = await build('docker-unavailable');

    const refused = await Promise.all(
      [
        { method: 'POST' as const, url: '/containers' },
        { method: 'PUT' as const, url: '/services' },
        { method: 'POST' as const, url: '/migrate-to-two' },
        { method: 'POST' as const, url: '/disaster-recovery/setup/first' },
        { method: 'PUT' as const, url: '/env/legacy-update?x=1' },
      ].map(request => app.inject(request)),
    );

    refused.forEach(response => {
      assert.equal(response.statusCode, 503);
      assert.equal(response.headers['retry-after'], '30');
      assert.equal(response.json().diagnosis.code, 'DOCKER_NOT_READY');
    });
    assert.equal(warnings.length, refused.length);
    assert.match(warnings[0], /^\[base-path\]/);
    await app.close();
  });

  it('never holds reads nor what works without Docker', async () => {
    const { app, asked } = await build('docker-unavailable');

    const answers = await Promise.all(
      [
        { method: 'GET' as const, url: '/containers' },
        { method: 'POST' as const, url: '/collect-logs' },
        { method: 'PUT' as const, url: '/update-channels' },
      ].map(request => app.inject(request)),
    );

    answers.forEach(response => assert.equal(response.statusCode, 200));
    assert.equal(asked.n, 0);
    await app.close();
  });
});
