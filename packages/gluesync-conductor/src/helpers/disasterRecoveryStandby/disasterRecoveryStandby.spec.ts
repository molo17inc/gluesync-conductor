import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, it } from 'node:test';

import decideStandbyUpdate, {
  MAX_PAIR_RUN_ID,
  readDisasterRecoveryRole,
} from './disasterRecoveryStandby';

describe('decideStandbyUpdate', () => {
  it('refuses without a pair run ID, whatever the role', async () => {
    assert.deepEqual(
      await decideStandbyUpdate(undefined, async () => 'STANDBY'),
      { allowed: false },
    );
    assert.deepEqual(await decideStandbyUpdate('  ', async () => 'STANDBY'), {
      allowed: false,
    });
  });

  it('allows a pair step on a STANDBY Core Hub', async () => {
    assert.deepEqual(
      await decideStandbyUpdate('pair-run-1', async () => 'STANDBY'),
      { allowed: true },
    );
  });

  it('refuses a pair step on the active site', async () => {
    const decision = await decideStandbyUpdate(
      'pair-run-1',
      async () => 'ACTIVE',
    );
    assert.equal(decision.allowed, false);
    assert.match(decision.reason ?? '', /ACTIVE, not STANDBY/);
  });

  it('refuses when the role cannot be read', async () => {
    const decision = await decideStandbyUpdate('pair-run-1', () =>
      Promise.reject(new Error('connect ECONNREFUSED')),
    );
    assert.equal(decision.allowed, false);
    assert.match(
      decision.reason ?? '',
      /could not be read: connect ECONNREFUSED/,
    );
  });

  it('refuses an over-long pair run ID before asking anything', async () => {
    const decision = await decideStandbyUpdate(
      'x'.repeat(MAX_PAIR_RUN_ID + 1),
      () => assert.fail('the role must not be read'),
    );
    assert.deepEqual(decision, {
      allowed: false,
      reason: 'pairRunId is too long',
    });
  });

  it('refuses an unknown role', async () => {
    const decision = await decideStandbyUpdate('pair-run-1', async () => '');
    assert.match(decision.reason ?? '', /unknown role, not STANDBY/);
  });
});

// The control port of a Core Hub without SSL: plain HTTP on a free port, so the
// HTTPS attempt fails its handshake and the reader must fall back to HTTP
describe('readDisasterRecoveryRole', () => {
  const saved = {
    host: process.env.CORE_HUB_NAME,
    port: process.env.GS_DR_CONTROL_PORT,
  };
  let server: http.Server | undefined;
  const paths: string[] = [];

  const listen = (body: unknown): Promise<number> => {
    const started = http.createServer((req, res) => {
      paths.push(req.url ?? '');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    });
    server = started;
    return new Promise(resolve => {
      started.listen(0, '127.0.0.1', () =>
        resolve((started.address() as AddressInfo).port),
      );
    });
  };

  const close = (target: http.Server | undefined): Promise<void> =>
    new Promise(resolve => {
      if (target) {
        target.close(() => resolve());
      } else {
        resolve();
      }
    });

  const restore = (key: string, value: string | undefined): void => {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  };

  beforeEach(() => {
    paths.length = 0;
    process.env.CORE_HUB_NAME = '127.0.0.1';
  });

  afterEach(async () => {
    restore('CORE_HUB_NAME', saved.host);
    restore('GS_DR_CONTROL_PORT', saved.port);
    const running = server;
    server = undefined;
    await close(running);
  });

  it('falls back to HTTP on GS_DR_CONTROL_PORT and upper-cases the role', async () => {
    const port = await listen({ status: 'UP', role: 'standby', epoch: 3 });
    process.env.GS_DR_CONTROL_PORT = String(port);

    assert.equal(await readDisasterRecoveryRole(), 'STANDBY');
    assert.deepEqual(paths, ['/health']);
  });

  it('reads an empty role when the answer has none', async () => {
    const port = await listen({ status: 'UP' });
    process.env.GS_DR_CONTROL_PORT = String(port);

    assert.equal(await readDisasterRecoveryRole(), '');
  });

  it('rejects when neither HTTPS nor HTTP answers', async () => {
    const port = await listen({});
    const closed = server;
    server = undefined;
    await close(closed);
    process.env.GS_DR_CONTROL_PORT = String(port);

    await assert.rejects(readDisasterRecoveryRole(), /ECONNREFUSED/);
  });

  it('does not ask a port other than GS_DR_CONTROL_PORT', async () => {
    const port = await listen({ role: 'STANDBY' });
    process.env.GS_DR_CONTROL_PORT = String(
      port + 1 === 65536 ? port - 1 : port + 1,
    );

    await assert.rejects(readDisasterRecoveryRole());
    assert.deepEqual(paths, []);
  });
});
