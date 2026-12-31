import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import fastify, { type FastifyPluginAsync } from 'fastify';

import buildLocalErrorReply from '../diagnosis/buildLocalErrorReply';
import { ComposeFileCorruptError } from '../helpers/composeFile/ensureValidCompose/composeFile.errors';
import { DiskFullError } from '../helpers/file/safeWriteFile/safeWriteFile.errors';
import { ControlOperationRunningError } from '../helpers/controlOperation/controlOperation.errors';
import loadWithStubs from '../testing/loadWithStubs';

type Subject = Readonly<{ default: FastifyPluginAsync }>;

// Fastify serializes a reply by its status schema and drops what the schema does
// not list, so each route has to name `diagnosis` for the statuses that carry it.
const guard = () => async () => undefined;

const route = (file: string, handlers: ReadonlyArray<string>) => {
  const failure = { current: undefined as unknown };
  const handler = async (_req: unknown, reply: any) => {
    const local = buildLocalErrorReply(failure.current);
    return reply.code(local?.statusCode ?? 500).send(local?.body);
  };

  const stubs = Object.fromEntries([
    ...handlers.map(h => [
      path.resolve(__dirname, '..', h),
      { default: handler },
    ]),
    [
      path.resolve(__dirname, '../security'),
      {
        requireConfig: guard,
        requireManage: guard,
        requireContainerAction: guard,
      },
    ],
  ]);
  const subject = loadWithStubs<Subject>(path.resolve(__dirname, file), stubs);

  return { failure, plugin: subject.default };
};

const call = async (
  file: string,
  handlers: ReadonlyArray<string>,
  request: Readonly<{
    method: 'GET' | 'POST' | 'PUT';
    url: string;
    payload?: object;
  }>,
  failure: unknown,
) => {
  const { failure: cell, plugin } = route(file, handlers);
  // eslint-disable-next-line functional/immutable-data
  cell.current = failure;
  const app = fastify({ ajv: { customOptions: { strict: false } } });
  await app.register(plugin);
  await app.ready();
  return app.inject(request);
};

const full = new DiskFullError('/srv/docker-compose.yml', 100, 5);
const corrupt = new ComposeFileCorruptError('/srv/docker-compose.yml', 'x');
const held = new ControlOperationRunningError(
  'docker-compose.yml',
  'update',
  '2026-12-21T10:00:00.000Z',
);

const cases = [
  {
    name: 'POST /containers',
    file: './containers',
    handlers: ['functions/container/doContainersAction/doContainersAction'],
    request: {
      method: 'POST',
      url: '/containers',
      payload: { action: 'update', ids: [] },
    },
  },
  {
    name: 'GET /containers',
    file: './containers',
    handlers: ['functions/container/listContainers/listContainers'],
    request: { method: 'GET', url: '/containers' },
    only: 'corrupt',
  },
  {
    name: 'POST /services',
    file: './services',
    handlers: ['functions/service/addServices/addServices'],
    request: { method: 'POST', url: '/services', payload: { services: [] } },
  },
  {
    name: 'GET /services',
    file: './services',
    handlers: ['functions/service/getServices/getServices'],
    request: { method: 'GET', url: '/services' },
    only: 'corrupt',
  },
  {
    name: 'PUT /env/legacy-update',
    file: './env',
    handlers: [
      'functions/env/legacyUpdate/getLegacyUpdate',
      'functions/env/legacyUpdate/setLegacyUpdate',
    ],
    request: {
      method: 'PUT',
      url: '/env/legacy-update',
      payload: { enabled: true },
    },
  },
  {
    name: 'POST /collect-logs',
    file: './support',
    handlers: ['functions/utility/collectLogs/collectLogs'],
    request: { method: 'POST', url: '/collect-logs', payload: {} },
  },
  {
    name: 'GET /compose-to-json',
    file: './system',
    handlers: [
      'functions/info/info',
      'functions/version/version',
      'functions/composeToJSON/composeToJSON',
      'functions/system/connectivity/connectivity',
    ],
    request: { method: 'GET', url: '/compose-to-json' },
  },
] as const;

// Every route that reads or writes the compose file or .env can answer it
const HELD_ROUTES = [
  { file: './containers', routes: ['GET /containers', 'POST /containers'] },
  {
    file: './services',
    routes: [
      'GET /services',
      'POST /services',
      'PUT /services',
      'GET /services/:id',
      'GET /services/:id/version/:releaseChannel?',
    ],
  },
  { file: './env', routes: ['PUT /env/legacy-update'] },
  { file: './support', routes: ['POST /collect-logs'] },
  { file: './system', routes: ['GET /compose-to-json'] },
  {
    file: './updateChannels',
    routes: ['GET /update-channels', 'PUT /update-channels'],
  },
  {
    file: './disasterRecovery',
    routes: [
      'GET /disaster-recovery/setup',
      'POST /disaster-recovery/setup/first',
      'POST /disaster-recovery/setup/pairing-code',
      'POST /disaster-recovery/setup/join',
      'POST /disaster-recovery/disable',
      'GET /disaster-recovery/proxy-certificate',
      'POST /disaster-recovery/proxy-certificate',
    ],
  },
] as const;

type Documented = Readonly<{ description?: string }>;

const documentedReplies = async (
  file: string,
): Promise<ReadonlyMap<string, Documented | undefined>> => {
  const { default: plugin } = loadWithStubs<Subject>(
    path.resolve(__dirname, file),
    {},
  );
  const found = new Map<string, Documented | undefined>();
  const app = fastify({ ajv: { customOptions: { strict: false } } });
  app.addHook('onRoute', ({ method, url, schema }) => {
    const response = schema?.response as
      | Readonly<Record<string, Documented>>
      | undefined;
    [method].flat().forEach(name => {
      found.set(`${name} ${url}`, response?.['503']);
    });
  });
  await app.register(plugin);
  await app.ready();
  return found;
};

const openapi = JSON.parse(
  readFileSync(path.resolve(__dirname, '../../openapi.json'), 'utf8'),
) as Readonly<{
  paths: Readonly<
    Record<
      string,
      Readonly<
        Record<string, Readonly<{ responses: Record<string, Documented> }>>
      >
    >
  >;
}>;

describe('the 503 of Gluesync Control is documented', () => {
  HELD_ROUTES.forEach(({ file, routes }) =>
    routes.forEach(name => {
      it(`${name}: in the route schema, and the same in openapi.json when it lists the route`, async () => {
        const reply = (await documentedReplies(file)).get(name);

        assert.match(reply?.description ?? '', /CONTROL_OPERATION_RUNNING/);

        const [method, url] = name.split(' ');
        const operation =
          openapi.paths[url.replaceAll(/:(\w+)/g, '{$1}')]?.[
            method.toLowerCase()
          ];
        if (operation) {
          assert.equal(
            operation.responses['503']?.description,
            reply?.description,
          );
        }
      });
    }),
  );
});

describe('error replies keep their diagnosis through the response schemas', () => {
  cases.forEach(({ name, file, handlers, request, ...rest }) => {
    const only = 'only' in rest ? rest.only : undefined;

    if (only !== 'corrupt') {
      it(`${name}: 507 with DISK_FULL`, async () => {
        const res = await call(file, handlers, request, full);

        assert.equal(res.statusCode, 507);
        assert.equal(res.json().diagnosis.code, 'DISK_FULL');
        assert.match(res.json().details, /not enough free disk space/);
      });
    }

    it(`${name}: 500 with COMPOSE_FILE_CORRUPT`, async () => {
      const res = await call(file, handlers, request, corrupt);

      assert.equal(res.statusCode, 500);
      assert.equal(res.json().diagnosis.code, 'COMPOSE_FILE_CORRUPT');
    });

    it(`${name}: 503 with CONTROL_OPERATION_RUNNING`, async () => {
      const res = await call(file, handlers, request, held);

      assert.equal(res.statusCode, 503);
      assert.equal(res.json().diagnosis.code, 'CONTROL_OPERATION_RUNNING');
      assert.match(res.json().details, /Gluesync Control/);
    });
  });
});
