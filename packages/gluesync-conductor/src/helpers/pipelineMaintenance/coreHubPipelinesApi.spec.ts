import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import loadWithStubs from '../../testing/loadWithStubs';
import type CreateApi from './coreHubPipelinesApi';
import {
  CoreHubApiError,
  CoreHubUnreachableError,
} from './pipelineMaintenance.errors';

type Request = Readonly<{
  method: string;
  url: string;
  headers: Record<string, string>;
  timeout: number;
  maxRedirects?: number;
}>;

type Reply = Readonly<{ data?: unknown; status?: number; network?: string }>;

const axiosError = (reply: Reply) =>
  Object.assign(new Error(reply.network ?? `status ${reply.status}`), {
    isAxiosError: true,
    response: reply.network
      ? undefined
      : { status: reply.status, data: reply.data },
  });

// One reply for every request to that path, or one per request, in order
const load = (replies: Record<string, Reply | Reply[]>) => {
  const requests: Request[] = [];
  const answer = async (
    method: string,
    url: string,
    config: Readonly<{
      headers: Record<string, string>;
      timeout: number;
      maxRedirects?: number;
    }>,
  ) => {
    requests.push({ method, url, ...config });
    const key = `${method} ${new URL(url).pathname}`;
    const planned = replies[key];
    const reply = (Array.isArray(planned) ? planned.shift() : planned) ?? {
      status: 404,
    };
    const status = reply.status ?? 200;
    const redirect = status >= 300 && status < 400;
    if (
      reply.network ||
      status >= 400 ||
      (redirect && config.maxRedirects === 0)
    ) {
      throw axiosError(reply);
    }
    // axios follows a redirect unless told not to: Core Hub's UI page, no auth
    return redirect
      ? { status: 200, data: '<!doctype html><title>Gluesync</title>' }
      : { status, data: reply.data };
  };
  const create = loadWithStubs<{ default: typeof CreateApi }>(
    path.resolve(__dirname, './coreHubPipelinesApi'),
    {
      axios: {
        default: {
          create: () => ({
            get: (url: string, config: never) => answer('GET', url, config),
            post: (url: string, _body: unknown, config: never) =>
              answer('POST', url, config),
          }),
          isAxiosError: (e: { isAxiosError?: boolean }) =>
            e?.isAxiosError === true,
        },
      },
    },
  ).default;
  return { create, requests };
};

const connected = {
  baseUrl: () => 'https://corehub:1717/',
  token: () => 'module-jwt',
  renewToken: async (): Promise<string | null> => null,
  timeoutMs: 1000,
  commandTimeoutMs: 5000,
};

const expired = {
  status: 401,
  data: {
    message:
      'Invalid authorization token, please retry or make a new login in order to obtain a fresh token',
  },
};

// The SDK's token: renewToken() replaces it, as a new handshake does
const sdk = (renewed: string | null) => {
  const cell = new Map<string, string | null>([['token', 'module-jwt']]);
  const renewals: string[] = [];
  return {
    renewals,
    options: {
      ...connected,
      token: () => cell.get('token') ?? null,
      renewToken: async () => {
        renewals.push('renew');
        cell.set('token', renewed);
        return renewed;
      },
    },
  };
};

describe('coreHubPipelinesApi', () => {
  it('lists the pipelines with the module token', async () => {
    const { create, requests } = load({
      'GET /pipelines': {
        data: [
          {
            id: 'p1',
            name: 'Orders',
            configurationCompleted: true,
            isInMaintenanceMode: false,
            sourceAgentsInfo: [],
          },
          {
            id: 'p2',
            configurationCompleted: false,
            isInMaintenanceMode: true,
          },
          { id: 'p3' },
          { name: 'no id' },
        ],
      },
    });

    const pipelines = await create(connected).listPipelines();

    assert.deepEqual(pipelines, [
      {
        id: 'p1',
        name: 'Orders',
        configurationCompleted: true,
        isInMaintenanceMode: false,
      },
      {
        id: 'p2',
        name: undefined,
        configurationCompleted: false,
        isInMaintenanceMode: true,
      },
      {
        id: 'p3',
        name: undefined,
        configurationCompleted: true,
        isInMaintenanceMode: false,
      },
    ]);
    assert.equal(requests[0].url, 'https://corehub:1717/pipelines');
    assert.equal(requests[0].headers.Authorization, 'Bearer module-jwt');
    assert.equal(requests[0].timeout, 1000);
  });

  it('calls a pipeline running when an entity syncs or migrates', async () => {
    const { create, requests } = load({
      'GET /pipelines/a/entities-status': {
        data: [
          { entityId: 'e1', isSyncActive: false, isMigrationActive: false },
          { entityId: 'e2', isSyncActive: true, isMigrationActive: false },
        ],
      },
      'GET /pipelines/b/entities-status': {
        data: [
          { entityId: 'e1', isSyncActive: false, isMigrationActive: true },
        ],
      },
      'GET /pipelines/c/entities-status': {
        data: [
          { entityId: 'e1', isSyncActive: false, isMigrationActive: false },
        ],
      },
      'GET /pipelines/d%2Fx/entities-status': { data: [] },
    });
    const api = create(connected);

    assert.equal(await api.isRunning('a'), true);
    assert.equal(await api.isRunning('b'), true);
    assert.equal(await api.isRunning('c'), false);
    assert.equal(await api.isRunning('d/x'), false);
    assert.equal(
      requests[3].url,
      'https://corehub:1717/pipelines/d%2Fx/entities-status',
    );
  });

  it('enters and exits maintenance mode with the command timeout', async () => {
    const { create, requests } = load({
      'POST /pipelines/p1/commands/maintenance/enter': { status: 202 },
      'POST /pipelines/p1/commands/maintenance/exit': { status: 202 },
    });
    const api = create(connected);

    await api.enterMaintenance('p1');
    await api.exitMaintenance('p1');

    assert.deepEqual(
      requests.map(r => [r.method, r.url, r.timeout]),
      [
        [
          'POST',
          'https://corehub:1717/pipelines/p1/commands/maintenance/enter',
          5000,
        ],
        [
          'POST',
          'https://corehub:1717/pipelines/p1/commands/maintenance/exit',
          5000,
        ],
      ],
    );
  });

  it("turns Core Hub's error answer into a CoreHubApiError with its status and message", async () => {
    const { create } = load({
      'POST /pipelines/p1/commands/maintenance/enter': {
        status: 500,
        data: {
          notificationId: 7,
          message: 'Failed to enter maintenance mode.',
          exceptionMessage: 'agent busy',
        },
      },
    });

    const error = await create(connected)
      .enterMaintenance('p1')
      .catch((e: unknown) => e);

    assert.ok(error instanceof CoreHubApiError);
    assert.equal(error.status, 500);
    assert.match(
      error.message,
      /putting pipeline p1 in maintenance mode: Core Hub answered 500 \(Failed to enter maintenance mode\. - agent busy\)/,
    );
  });

  it('a refused connection is CoreHubUnreachableError', async () => {
    const { create } = load({
      'GET /pipelines': { network: 'connect ECONNREFUSED 10.0.0.2:1717' },
    });

    const error = await create(connected)
      .listPipelines()
      .catch((e: unknown) => e);

    assert.ok(error instanceof CoreHubUnreachableError);
    assert.match(error.message, /ECONNREFUSED/);
  });

  it('without a module token nothing is sent: CoreHubUnreachableError', async () => {
    const { create, requests } = load({});

    const error = await create({ ...connected, token: () => null })
      .listPipelines()
      .catch((e: unknown) => e);

    assert.ok(error instanceof CoreHubUnreachableError);
    assert.match(error.message, /not connected to Core Hub/);
    assert.equal(requests.length, 0);
  });

  it('without a Core Hub address nothing is sent: CoreHubUnreachableError', async () => {
    const { create, requests } = load({});

    const error = await create({ ...connected, baseUrl: () => null })
      .exitMaintenance('p1')
      .catch((e: unknown) => e);

    assert.ok(error instanceof CoreHubUnreachableError);
    assert.equal(requests.length, 0);
  });

  it('a refused module token is renewed and the request sent once more', async () => {
    const { create, requests } = load({
      'GET /pipelines': [expired, { data: [{ id: 'p1' }] }],
    });
    const { options, renewals } = sdk('fresh-jwt');

    const pipelines = await create(options).listPipelines();

    assert.deepEqual(
      pipelines.map(p => p.id),
      ['p1'],
    );
    assert.equal(renewals.length, 1);
    assert.deepEqual(
      requests.map(r => r.headers.Authorization),
      ['Bearer module-jwt', 'Bearer fresh-jwt'],
    );
  });

  it('a maintenance command refused with 401 is sent again with the new token', async () => {
    const { create, requests } = load({
      'POST /pipelines/p1/commands/maintenance/enter': [expired, {}],
    });
    const { options } = sdk('fresh-jwt');

    await create(options).enterMaintenance('p1');

    assert.equal(requests.length, 2);
    assert.equal(requests[1].headers.Authorization, 'Bearer fresh-jwt');
    assert.equal(requests[1].timeout, 5000);
  });

  it('a token another request already renewed is used without a new handshake', async () => {
    const { create, requests } = load({
      'GET /pipelines': [expired, { data: [] }],
    });
    const cell = new Map([['token', 'module-jwt']]);
    const renewals: string[] = [];
    const api = create({
      ...connected,
      token: () => cell.get('token') ?? null,
      renewToken: async () => {
        renewals.push('renew');
        return 'never-used';
      },
    });

    const listing = api.listPipelines();
    // The other request renewed it while this one was on its way
    cell.set('token', 'renewed-elsewhere');
    await listing;

    assert.equal(renewals.length, 0);
    assert.equal(requests[1].headers.Authorization, 'Bearer renewed-elsewhere');
  });

  it('no token at all (a connection already under way) starts no second renewal', async () => {
    const { create, requests } = load({ 'GET /pipelines': expired });
    const cell = new Map<string, string | null>([['token', 'module-jwt']]);
    const renewals: string[] = [];
    const api = create({
      ...connected,
      token: () => cell.get('token') ?? null,
      renewToken: async () => {
        renewals.push('renew');
        return null;
      },
    });

    const listing = api.listPipelines().catch((e: unknown) => e);
    // A renewal that timed out left the token empty while it still connects
    cell.set('token', null);
    const error = await listing;

    assert.ok(error instanceof CoreHubUnreachableError);
    assert.equal(renewals.length, 0);
    assert.equal(requests.length, 1);
  });

  it('no new token in time is CoreHubUnreachableError: the update waits for Core Hub', async () => {
    const { create, requests } = load({ 'GET /pipelines': expired });
    const { options } = sdk(null);

    const error = await create(options)
      .listPipelines()
      .catch((e: unknown) => e);

    assert.ok(error instanceof CoreHubUnreachableError);
    assert.match(
      error.message,
      /listing the pipelines: Core Hub refused the module token and gave no new one yet/,
    );
    assert.equal(requests.length, 1);
  });

  it('a new token refused as well is a CoreHubApiError 401, sent only twice', async () => {
    const { create, requests } = load({ 'GET /pipelines': expired });
    const { options, renewals } = sdk('fresh-jwt');

    const error = await create(options)
      .listPipelines()
      .catch((e: unknown) => e);

    assert.ok(error instanceof CoreHubApiError);
    assert.equal(error.status, 401);
    assert.match(error.message, /Invalid authorization token/);
    assert.equal(renewals.length, 1);
    assert.equal(requests.length, 2);
  });

  it('other refusals are not retried', async () => {
    const { create, requests } = load({ 'GET /pipelines': { status: 403 } });
    const { options, renewals } = sdk('fresh-jwt');

    const error = await create(options)
      .listPipelines()
      .catch((e: unknown) => e);

    assert.ok(error instanceof CoreHubApiError);
    assert.equal(error.status, 403);
    assert.equal(renewals.length, 0);
    assert.equal(requests.length, 1);
  });

  describe('touchSession', () => {
    const meRefusal = {
      status: 401,
      data: {
        message:
          'Your session has expired or your user no longer exists. Please log in again.',
      },
    };

    const create500OrDown = async (reply: Reply) => {
      const { create } = load({ 'GET /system/conditions': reply });
      return create(connected)
        .touchSession()
        .catch((e: unknown) => e);
    };

    it('reads /system/conditions with the module token: alive', async () => {
      const { create, requests } = load({
        'GET /system/conditions': { data: [] },
      });
      const { options, renewals } = sdk('fresh-jwt');

      assert.equal(await create(options).touchSession(), 'alive');
      assert.deepEqual(
        requests.map(
          r =>
            `${r.method} ${new URL(r.url).pathname} ${r.headers.Authorization}`,
        ),
        ['GET /system/conditions Bearer module-jwt'],
      );
      assert.equal(renewals.length, 0);
    });

    it('a refused token is renewed at once: renewed', async () => {
      const { create } = load({ 'GET /system/conditions': expired });
      const { options, renewals } = sdk('fresh-jwt');

      assert.equal(await create(options).touchSession(), 'renewed');
      assert.equal(renewals.length, 1);
    });

    it("a 401 without Core Hub's refusal text (a proxy in front of it) is not a dead token", async () => {
      const { create } = load({
        'GET /system/conditions': { status: 401, data: 'Unauthorized' },
      });
      const { options, renewals } = sdk('fresh-jwt');

      assert.equal(await create(options).touchSession(), 'alive');
      assert.equal(renewals.length, 0);
    });

    it('renew: false reports a refused token without renewing it', async () => {
      const { create } = load({ 'GET /system/conditions': expired });
      const { options, renewals } = sdk('fresh-jwt');

      assert.equal(
        await create(options).touchSession({ renew: false }),
        'refused',
      );
      assert.equal(renewals.length, 0);
    });

    it('a refused token with no new one in time: not-renewed', async () => {
      const { create } = load({ 'GET /system/conditions': expired });
      const { options } = sdk(null);

      assert.equal(await create(options).touchSession(), 'not-renewed');
    });

    it('a Core Hub without /system/conditions is asked /authentication/me', async () => {
      const { create, requests } = load({
        'GET /authentication/me': { data: { username: 'admin' } },
      });
      const { options, renewals } = sdk('fresh-jwt');

      assert.equal(await create(options).touchSession(), 'alive');
      assert.deepEqual(
        requests.map(r => new URL(r.url).pathname),
        ['/system/conditions', '/authentication/me'],
      );
      assert.equal(renewals.length, 0);
    });

    it('a Core Hub 2.2 redirects /system/conditions to its UI: not followed, /authentication/me is asked', async () => {
      const { create, requests } = load({
        'GET /system/conditions': { status: 302 },
        'GET /authentication/me': expired,
      });
      const { options, renewals } = sdk('fresh-jwt');

      assert.equal(await create(options).touchSession(), 'renewed');
      assert.deepEqual(
        requests.map(r => `${new URL(r.url).pathname} ${r.maxRedirects}`),
        ['/system/conditions 0', '/authentication/me undefined'],
      );
      assert.equal(renewals.length, 1);
    });

    it("/authentication/me's 401 for a module with no user of its name still means the token works", async () => {
      const { create } = load({ 'GET /authentication/me': meRefusal });
      const { options, renewals } = sdk('fresh-jwt');

      assert.equal(await create(options).touchSession(), 'alive');
      assert.equal(renewals.length, 0);
    });

    it("/authentication/me's authentication refusal renews the token", async () => {
      const { create } = load({ 'GET /authentication/me': expired });
      const { options, renewals } = sdk('fresh-jwt');

      assert.equal(await create(options).touchSession(), 'renewed');
      assert.equal(renewals.length, 1);
    });

    it('an unreachable Core Hub is CoreHubUnreachableError, a 500 a CoreHubApiError', async () => {
      const down = await create500OrDown({
        network: 'connect ECONNREFUSED 10.0.0.2:1717',
      });
      const failing = await create500OrDown({ status: 500 });

      assert.ok(down instanceof CoreHubUnreachableError);
      assert.ok(failing instanceof CoreHubApiError);
      assert.match(
        String((failing as Error).message),
        /keeping the Core Hub session alive: Core Hub answered 500/,
      );
    });
  });

  it('a list that is not a list is a CoreHubApiError', async () => {
    const { create } = load({ 'GET /pipelines': { data: '<html>' } });

    const error = await create(connected)
      .listPipelines()
      .catch((e: unknown) => e);

    assert.ok(error instanceof CoreHubApiError);
  });
});
