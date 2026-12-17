/* eslint-disable functional/immutable-data, functional/prefer-immutable-types -- fake Fastify objects and recorders for the test */
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import fastify from 'fastify';

import { ProxyCertificateRefusal } from '../../../helpers/proxyCertificate/proxyCertificate.errors';
import errorHandlerPlugin from '../../../plugins/errorHandlerPlugin';
import deferred from '../../../utils/deferred';
import loadWithStubs from '../../../testing/loadWithStubs';
import type { DisasterRecoveryHandler } from '../disasterRecovery.model';

const here = (p: string): string => path.resolve(__dirname, p);
const helper = (p: string): string =>
  path.resolve(__dirname, '../../../helpers', p);

const CERTIFICATE = {
  pem: 'PEM',
  sha256: 'AB:CD',
  subject: 'CN=site-a.example.com',
  names: ['site-a.example.com'],
  notBefore: '2026-12-17T09:55:00.000Z',
  notAfter: '2029-03-21T09:55:00.000Z',
  sharedKitKey: false,
  generated: true,
};

type Setup = {
  mode?: 'compose' | 'swarm' | null;
  replaceError?: unknown;
  restartError?: unknown;
  busy?: boolean;
};

const build = async (setup: Setup = {}) => {
  const events: string[] = [];
  const restarted = deferred<undefined>();
  const handler = loadWithStubs<{ default: DisasterRecoveryHandler }>(
    here('./postProxyCertificate'),
    {
      [helper('orchestrator/getOrchestrator/getOrchestrator')]: {
        getDecidedOrchestrator: async () =>
          setup.mode === null ? undefined : { mode: setup.mode ?? 'compose' },
      },
      [helper('composeFile/readComposeFile/readComposeFile')]: {
        readComposeFile: async () => ({ services: {} }),
      },
      [helper('proxyCertificate/proxyCertificate')]: {
        replaceProxyCertificate: async (
          _compose: unknown,
          hosts: ReadonlyArray<string>,
        ) => {
          events.push(`replace ${hosts.join(',')}`);
          if (setup.replaceError) {
            throw setup.replaceError;
          }
          return {
            certificate: CERTIFICATE,
            proxyService: 'reverse-proxy',
            restart: async () => {
              events.push('restart');
              restarted.resolve(undefined);
              if (setup.restartError) {
                throw setup.restartError;
              }
            },
          };
        },
      },
      [here('../runDisasterRecoveryChange/runDisasterRecoveryChange')]: {
        whenFlushed: async () => {
          events.push('flushed');
        },
      },
      [here('../../container/doContainersAction/doContainersAction')]: {
        enterContainerAction: (
          _key: unknown,
          perform: () => Promise<unknown>,
        ) => {
          if (setup.busy) {
            return {
              kind: 'busy',
              running: { action: 'update', since: '2026-12-17T10:00:00Z' },
            };
          }
          perform().catch(() => undefined);
          return { kind: 'started' };
        },
      },
    },
  ).default;
  const app = fastify();

  await app.register(errorHandlerPlugin);
  app.decorate('docker', { getter: () => ({}) } as never);
  app.post('/disaster-recovery/proxy-certificate', handler);
  await app.ready();

  const post = (hosts: unknown) =>
    app.inject({
      method: 'POST',
      url: '/disaster-recovery/proxy-certificate',
      payload: { hosts } as never,
    });

  return { app, events, post, restarted: restarted.promise };
};

describe('postProxyCertificate', () => {
  it('answers 202 with the certificate, then restarts the proxy once the answer is out', async () => {
    const { app, events, post, restarted } = await build();

    const res = await post(['Site-A.example.com']);
    await restarted;

    assert.equal(res.statusCode, 202);
    assert.deepEqual(res.json(), {
      success: true,
      data: { certificate: CERTIFICATE, restarting: ['reverse-proxy'] },
    });
    assert.deepEqual(events, [
      'replace site-a.example.com',
      'flushed',
      'restart',
    ]);
    await app.close();
  });

  it('refuses hosts that are not DNS names or IP addresses with 400, before anything', async () => {
    const { app, events, post } = await build();

    const res = await post(['*.example.com']);

    assert.equal(res.statusCode, 400);
    assert.match(res.json().details, /neither a DNS name nor an IP address/);
    assert.deepEqual(events, []);
    await app.close();
  });

  it('answers 409 for a certificate of the customer, and on Swarm', async () => {
    const own = await build({
      replaceError: new ProxyCertificateRefusal('a certificate of its own'),
    });
    const swarm = await build({ mode: 'swarm' });

    const [ownRes, swarmRes] = [
      await own.post(['a.example.com']),
      await swarm.post(['a.example.com']),
    ];

    assert.equal(ownRes.statusCode, 409);
    assert.equal(ownRes.json().details, 'a certificate of its own');
    assert.equal(swarmRes.statusCode, 409);
    assert.match(swarmRes.json().details, /Swarm secrets/);
    assert.deepEqual(swarm.events, []);
    await own.app.close();
    await swarm.app.close();
  });

  it('answers 409 with Retry-After while another container action runs, and 503 when Docker does not answer', async () => {
    const busy = await build({ busy: true });
    const unknown = await build({ mode: null });

    const busyRes = await busy.post(['a.example.com']);
    const unknownRes = await unknown.post(['a.example.com']);

    assert.equal(busyRes.statusCode, 409);
    assert.equal(busyRes.headers['retry-after'], '30');
    assert.equal(unknownRes.statusCode, 503);
    assert.deepEqual([...busy.events, ...unknown.events], []);
    await busy.app.close();
    await unknown.app.close();
  });

  it('keeps the 202 when the restart fails afterwards: the files are put back by the restart itself', async () => {
    const { app, post, restarted } = await build({
      restartError: new Error('the proxy did not start'),
    });

    const res = await post(['a.example.com']);
    await restarted;

    assert.equal(res.statusCode, 202);
    await app.close();
  });
});
