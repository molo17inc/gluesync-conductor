import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import fastify, { type FastifyPluginAsync } from 'fastify';
import pino from 'pino';

import loadWithStubs from '../testing/loadWithStubs';
import { createFastifyHttpsOptions } from '../utils/ssl';

type Subject = Readonly<{ default: FastifyPluginAsync }>;

const load = (waitFails?: Error) => {
  const docker = { id: 'docker-client' };
  const waits: unknown[][] = [];
  const subject = loadWithStubs<Subject>(path.resolve(__dirname, './docker'), {
    [path.resolve(__dirname, '../utils/docker/getDocker')]: {
      getDocker: () => docker,
    },
    [path.resolve(__dirname, '../utils/docker/dockerSafeCall')]: {
      default: async (fn: (d: unknown) => Promise<unknown>) => fn(docker),
    },
    [path.resolve(
      __dirname,
      '../helpers/dockerode/waitForDockerDaemon/waitForDockerDaemon',
    )]: {
      default: async (...args: unknown[]) => {
        waits.push(args);
        if (waitFails) {
          throw waitFails;
        }
      },
    },
    [path.resolve(__dirname, '../utils/logger')]: {
      getLogger: () => ({ id: 'logger' }),
    },
  });
  const lines: Record<string, unknown>[] = [];
  const app = fastify({
    loggerInstance: pino(
      { level: 'info', serializers: { error: pino.stdSerializers.err } },
      { write: (line: string) => lines.push(JSON.parse(line)) },
    ),
  });
  return { app, subject, docker, waits, lines };
};

describe('docker plugin', () => {
  it('waits for the daemon, then exposes the client and the safe wrapper', async () => {
    const { app, subject, docker, waits, lines } = load();
    await app.register(subject.default);
    await app.ready();
    assert.equal((app as any).docker, docker);
    assert.equal(typeof (app as any).dockerSafeCall, 'function');
    // On the client the server keeps, not on one rebuilt for the wait
    assert.equal(waits.length, 1);
    assert.equal(waits[0][0], docker);
    assert.deepEqual(waits[0][1], { id: 'logger' });
    assert.deepEqual(waits[0][2], {
      totalTimeoutMs: 6000,
      perAttemptTimeoutMs: 1500,
    });
    assert.ok(
      lines.some(l => l.msg === 'Docker plugin registered successfully'),
    );
    await app.close();
  });

  it('starts anyway when the daemon does not answer in time', async () => {
    const { app, subject, docker, lines } = load(new Error('not ready'));
    await app.register(subject.default);
    await app.ready();
    assert.equal((app as any).docker, docker);
    assert.equal(typeof (app as any).dockerSafeCall, 'function');
    const warning = lines.find(l =>
      /Docker daemon not ready at startup/.test(String(l.msg)),
    );
    assert.equal(warning?.level, 40);
    assert.equal((warning?.error as { message: string }).message, 'not ready');
    assert.equal(
      lines.some(l => l.msg === 'Docker plugin registered successfully'),
      false,
    );
    await app.close();
  });

  // Fastify gives each plugin 10 s (AVV_ERR_PLUGIN_EXEC_TIMEOUT); a startup
  // wait longer than that crash-looped Conductor instead of starting it anyway
  it('lets Fastify finish loading it while the daemon never answers', async () => {
    // A ping that never settles
    const silent = {
      ping: () =>
        new Promise(() => {
          /* never answers */
        }),
    };
    const quiet = { info: () => 0, warn: () => 0, debug: () => 0 };
    const subject = loadWithStubs<
      Readonly<{ default: FastifyPluginAsync<{ startupWaitMs?: number }> }>
    >(path.resolve(__dirname, './docker'), {
      [path.resolve(__dirname, '../utils/docker/getDocker')]: {
        getDocker: () => silent,
      },
      [path.resolve(__dirname, '../utils/logger')]: {
        getLogger: () => quiet,
      },
    });
    const lines: Record<string, unknown>[] = [];
    const app = fastify({
      pluginTimeout: 2000,
      loggerInstance: pino(
        { level: 'info' },
        {
          write: (line: string) => lines.push(JSON.parse(line)),
        },
      ),
    });

    await app.register(subject.default, { startupWaitMs: 300 });
    await app.ready();

    assert.equal((app as any).docker, silent);
    assert.ok(
      lines.some(l => /Docker daemon not ready at startup/.test(String(l.msg))),
    );
    await app.close();
  });

  it("keeps its default wait inside Fastify's plugin timeout", () => {
    const { DOCKER_STARTUP_WAIT_MS, DOCKER_PING_TIMEOUT_MS } = loadWithStubs<
      Readonly<{
        DOCKER_STARTUP_WAIT_MS: number;
        DOCKER_PING_TIMEOUT_MS: number;
      }>
    >(path.resolve(__dirname, './docker'), {
      [path.resolve(__dirname, '../utils/docker/getDocker')]: {
        getDocker: () => ({}),
      },
    });
    // The server's own options, so a pluginTimeout set there counts too
    const pluginTimeout =
      createFastifyHttpsOptions().pluginTimeout ??
      fastify().initialConfig.pluginTimeout ??
      0;
    // The wait caps each ping by the time left; one ping more is the margin
    assert.ok(DOCKER_STARTUP_WAIT_MS + DOCKER_PING_TIMEOUT_MS <= pluginTimeout);
  });
});
