import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import fastify, {
  type FastifyInstance,
  type RouteHandlerMethod,
} from 'fastify';

import infoHandler from '../functions/info/info';
import versionHandler from '../functions/version/version';
import { resetContainerEngineCache } from '../helpers/containerRuntime/containerEngine';
import {
  ORCHESTRATOR_WAIT_MS,
  resetOrchestratorCache,
} from '../helpers/orchestrator/getOrchestrator/getOrchestrator';
import {
  pendingDocker,
  shortenAbortTimeouts,
  startHangingDocker,
} from '../testing/hangingDocker';
import loadWithStubs from '../testing/loadWithStubs';
import basePathGuardPlugin from './basePathGuard';
import swarmManagerGuardPlugin from './swarmManagerGuard';

const savedBasePath = process.env.BASE_PATH;
const savedOrchestrator = process.env.CONDUCTOR_ORCHESTRATOR;

const restore = (key: string, value: string | undefined): void => {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
};

beforeEach(() => {
  delete process.env.CONDUCTOR_ORCHESTRATOR;
  process.env.BASE_PATH = '.';
  resetOrchestratorCache();
  resetContainerEngineCache();
});

afterEach(() => {
  restore('BASE_PATH', savedBasePath);
  restore('CONDUCTOR_ORCHESTRATOR', savedOrchestrator);
  resetOrchestratorCache();
});

type Handlers = Readonly<{
  getUpdateChannels: RouteHandlerMethod;
  putUpdateChannels: RouteHandlerMethod;
}>;

// The real handlers: only the compose file, the catalog and Core Hub's dev
// mode are stubbed, everything they ask Docker is not
const src = path.resolve(__dirname, '..');
const composeStub = (written: unknown[] = []) => ({
  [`${src}/helpers/composeFile/readComposeFile/readComposeFile`]: {
    readComposeFile: async () => ({
      services: {
        'gluesync-core-hub': {
          image: 'molo17/gluesync-core-hub:2.3.0.0',
          labels: { 'com.molo17.conductor.type': 'core-hub' },
        },
      },
    }),
  },
  [`${src}/helpers/composeFile/writeComposeFile/writeComposeFile`]: {
    writeComposeFile: async (file: unknown) => {
      written.push(file);
    },
  },
});

const updateChannelsHandlers = (written: unknown[]): Handlers =>
  loadWithStubs<Handlers>(`${src}/functions/updateChannels/updateChannels`, {
    ...composeStub(written),
    [`${src}/helpers/agentInfo/agentInfo`]: { default: async () => null },
    [`${src}/helpers/devMode/coreHubDevMode`]: { default: async () => true },
  });

const listContainersHandler = (): RouteHandlerMethod =>
  loadWithStubs<Readonly<{ default: RouteHandlerMethod }>>(
    `${src}/functions/container/listContainers/listContainers`,
    composeStub(),
  ).default;

// The guards in the order index.ts registers them
const build = async (
  docker: unknown,
  written: unknown[] = [],
): Promise<FastifyInstance> => {
  const app = fastify();
  app.decorate('docker', docker as FastifyInstance['docker']);
  await app.register(swarmManagerGuardPlugin);
  await app.register(basePathGuardPlugin);
  const ok = async () => ({ ok: true });
  app.post('/containers', ok);
  app.post('/collect-logs', ok);
  app.put('/env/legacy-update', ok);
  const channels = updateChannelsHandlers(written);
  app.get('/update-channels', channels.getUpdateChannels);
  app.put('/update-channels', channels.putUpdateChannels);
  app.get('/containers', listContainersHandler());
  app.get('/info', infoHandler);
  app.get('/version', versionHandler);
  await app.ready();

  return app;
};

const turn = (): Promise<void> =>
  new Promise(resolve => {
    setImmediate(resolve);
  });

const waitForCondition = async (met: () => boolean): Promise<void> => {
  if (!met()) {
    await turn();
    await waitForCondition(met);
  }
};

describe('requests while Docker never answers', () => {
  const NEVER = [
    ['accepts the connection', startHangingDocker],
    [
      'keeps the connect pending',
      async () => ({ docker: pendingDocker(), close: async () => undefined }),
    ],
  ] as const;

  NEVER.forEach(([how, start]) => {
    it(
      `refuses operations with DOCKER_NOT_READY: ${how}`,
      { timeout: 8000 },
      async t => {
        shortenAbortTimeouts(t);
        const { docker, close } = await start();
        const app = await build(docker);
        t.after(async () => {
          await app.close();
          await close();
        });

        const refused = await Promise.all([
          app.inject({ method: 'POST', url: '/containers' }),
          app.inject({ method: 'PUT', url: '/env/legacy-update' }),
        ]);

        refused.forEach(response => {
          assert.equal(response.statusCode, 503);
          assert.equal(response.headers['retry-after'], '30');
          assert.equal(response.json().diagnosis.code, 'DOCKER_NOT_READY');
        });
      },
    );

    it(`answers the reads: ${how}`, { timeout: 8000 }, async t => {
      shortenAbortTimeouts(t);
      const { docker, close } = await start();
      const app = await build(docker);
      t.after(async () => {
        await app.close();
        await close();
      });

      const [channels, info, version] = await Promise.all(
        ['/update-channels', '/info', '/version'].map(url =>
          app.inject({ method: 'GET', url }),
        ),
      );

      // The versions come from the compose file
      assert.equal(channels.statusCode, 200);
      assert.equal(channels.json().data.components[0].running, '2.3.0.0');
      assert.equal(info.statusCode, 503);
      assert.equal(version.statusCode, 503);
    });
  });

  // The engine of a container list that hangs, or is only slow: `_ping` and
  // the inspect of Conductor itself answer
  const partlyUp = (list: () => Promise<unknown>) => ({
    ping: async () => 'OK',
    info: list,
    listContainers: list,
    getContainer: (id: string) => ({
      inspect: async () =>
        id === 'core-hub'
          ? { Config: { Image: 'molo17/gluesync-core-hub:2.3.3.0' } }
          : { Config: { Labels: {} } },
    }),
  });

  it(
    'answers when only the container list hangs',
    { timeout: 4000 },
    async t => {
      shortenAbortTimeouts(t);
      const app = await build(
        partlyUp(
          () =>
            new Promise(() => {
              /* never */
            }),
        ),
      );
      t.after(() => app.close());

      const [channels, containers] = await Promise.all(
        ['/update-channels', '/containers'].map(url =>
          app.inject({ method: 'GET', url }),
        ),
      );

      assert.equal(channels.statusCode, 200);
      assert.equal(channels.json().data.components[0].running, '2.3.0.0');
      assert.equal(containers.statusCode, 503);
      assert.equal(containers.json().diagnosis.code, 'DOCKER_NOT_READY');
    },
  );

  it(
    'closes the connections of a container list it gave up on',
    { timeout: 8000 },
    async t => {
      const hanging = await startHangingDocker();
      shortenAbortTimeouts(t, () =>
        waitForCondition(() => hanging.seen() === 2),
      );
      const app = await build({
        ...partlyUp(async () => ({})),
        info: (options: object) => hanging.docker.info(options as never),
        listContainers: (options: object) =>
          hanging.docker.listContainers(options),
      });
      t.after(async () => {
        await app.close();
        await hanging.close();
      });

      const response = await app.inject({ method: 'GET', url: '/containers' });

      assert.equal(response.statusCode, 503);
      assert.equal(hanging.seen(), 2);
      await waitForCondition(() => hanging.open() === 0);
    },
  );

  it('reads the running version from a Docker that is only slow', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const asked: Array<() => void> = [];
    const app = await build(
      partlyUp(
        () =>
          new Promise(resolve => {
            asked.push(() => resolve([{ Id: 'core-hub', State: 'running' }]));
          }),
      ),
    );
    t.after(() => app.close());

    const answer = app.inject({ method: 'GET', url: '/update-channels' });
    await waitForCondition(() => asked.length === 1);
    // Longer than a ping of waitForDockerDaemon is given
    t.mock.timers.tick(3000);
    asked[0]();

    // Not the tag of the compose file, which can be stale
    assert.equal((await answer).json().data.components[0].running, '2.3.3.0');
  });

  it(
    'saves no channels while the mode is unknown',
    { timeout: 4000 },
    async t => {
      shortenAbortTimeouts(t);
      const written: unknown[] = [];
      const app = await build(pendingDocker(), written);
      t.after(() => app.close());

      const response = await app.inject({
        method: 'PUT',
        url: '/update-channels',
        payload: { overrides: {} },
      });

      assert.equal(response.statusCode, 503);
      assert.equal(response.json().diagnosis.code, 'DOCKER_NOT_READY');
      assert.deepEqual(written, []);
    },
  );

  it('refuses a write on a swarm worker that is slow to say so', async t => {
    process.env.CONDUCTOR_ORCHESTRATOR = 'swarm';
    process.env.SWARM_STACK_NAMESPACE = 'gs';
    process.env.BASE_PATH = '/opt/gluesync';
    t.after(() => {
      delete process.env.SWARM_STACK_NAMESPACE;
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const asked: Array<() => void> = [];
    const slow = new Map([['info', true]]);
    const worker = { Swarm: { ControlAvailable: false } };
    const app = await build({
      version: async () => ({}),
      getContainer: () => ({ inspect: async () => ({ Config: {} }) }),
      info: async () =>
        slow.get('info')
          ? new Promise(resolve => {
              asked.push(() => resolve(worker));
            })
          : worker,
    });
    t.after(() => app.close());
    const post = (url: string) => app.inject({ method: 'POST', url });

    const first = post('/containers');
    const logs = post('/collect-logs');
    // Both are in the guard, and the detection waits for `/info`
    await waitForCondition(() => asked.length > 0);
    await turn();
    t.mock.timers.tick(ORCHESTRATOR_WAIT_MS);

    assert.equal((await first).statusCode, 503);
    assert.equal((await first).json().diagnosis.code, 'DOCKER_NOT_READY');
    assert.equal((await first).headers['retry-after'], '30');
    // What support needs when Docker does not work is not refused
    assert.equal((await logs).statusCode, 200);

    slow.set('info', false);
    asked.forEach(answer => answer());
    await turn();

    assert.equal(
      (await post('/containers')).json().diagnosis.code,
      'SWARM_NOT_MANAGER',
    );
  });

  it('holds a forced swarm in the guard for one wait only', async t => {
    process.env.CONDUCTOR_ORCHESTRATOR = 'swarm';
    const app = await build(pendingDocker());
    t.after(() => app.close());
    t.mock.timers.enable({ apis: ['setTimeout'] });

    const answer = app.inject({ method: 'GET', url: '/does-not-exist' });
    // The guard's timer exists once the request has reached the hook
    await turn();
    t.mock.timers.tick(ORCHESTRATOR_WAIT_MS);

    assert.equal((await answer).statusCode, 404);
  });
});
