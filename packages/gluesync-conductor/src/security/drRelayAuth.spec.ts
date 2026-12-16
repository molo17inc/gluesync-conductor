import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';

import { Readable } from 'node:stream';

import authPlugin, {
  DR_RELAY_BODY_LIMIT_BYTES,
  requireContainerAction,
} from './auth';
import { type Introspector, setIntrospector } from './corehubIntrospect';
import {
  type DrHmacVerifier,
  createDrHmacVerifier,
  drRelayResponseSignature,
  drRelaySignature,
  MAX_SKEW_SECONDS,
  isRelayedBodyAllowed,
  isRelayedEndpoint,
  resetDrVerifier,
  setDrEnvFileReader,
  setDrProcessStart,
} from './drRelayAuth';

// Vectors shared with gluesync-kotlin DrHmacCrossCheckTest: the Core Hub's
// DrHmac verifies the same headers, so both sides sign the same way.
const SECRET = 'fixture-secret';
const NOW = 1_700_000_000;
const NONCE = '00112233445566778899aabbccddeeff';
const GET_PATH = '/containers?type=all';
const GET_HEADER = `${NOW}.site-a.${NONCE}.2bb270fb680b2d991004956db824fd785b37fddb9bc0ddf521743f168105b1db`;
const POST_BODY =
  '{"action":"update","ids":["service-a"],"releaseChannel":"ga"}';
const ANSWER_BODY = '{"success":true,"data":[]}';
const ANSWER_SIGNATURE =
  '6526f783a5be647f87c9baf2fd8199fd7330ff3b680fb422e3b792dd67830414';
const POST_HEADER = `${NOW}.site-a.${NONCE}.f9d2ccba62418f75c1510cd3205424ea6bd2c2e3e7c260ed74bab3d3bd7856a6`;

const verifier = (
  options: Partial<{
    now: number;
    nodeId: string;
    monotonic: () => number;
  }> = {},
): DrHmacVerifier =>
  createDrHmacVerifier({
    sharedSecret: SECRET,
    nodeId: options.nodeId ?? 'site-b',
    clock: () => options.now ?? NOW,
    monotonicMs: options.monotonic ?? (() => 0),
  });

describe('DrHmacVerifier', () => {
  it('verifies the vectors signed the Core Hub way', () => {
    const v = verifier();
    assert.equal(v.verify(GET_HEADER, 'GET', GET_PATH), true);
    assert.equal(
      v.verify(POST_HEADER, 'post', '/containers', Buffer.from(POST_BODY)),
      true,
    );
  });

  it('computes the signature of the vectors', () => {
    assert.equal(
      drRelaySignature(
        SECRET,
        { ts: String(NOW), signer: 'site-a', nonce: NONCE },
        'GET',
        GET_PATH,
        Buffer.alloc(0),
      ),
      GET_HEADER.split('.')[3],
    );
  });

  it('signs an answer the Core Hub way', () => {
    assert.equal(
      drRelayResponseSignature(
        SECRET,
        { ts: String(NOW), signer: 'site-b', nonce: NONCE },
        200,
        GET_HEADER,
        Buffer.from(ANSWER_BODY),
      ),
      ANSWER_SIGNATURE,
    );
    const [ts, signer, nonce, signature] = verifier()
      .signResponse(GET_HEADER, 200, Buffer.from(ANSWER_BODY))
      .split('.');
    assert.equal(ts, String(NOW));
    assert.equal(signer, 'site-b');
    assert.equal(
      signature,
      drRelayResponseSignature(
        SECRET,
        { ts, signer, nonce },
        200,
        GET_HEADER,
        Buffer.from(ANSWER_BODY),
      ),
    );
    const unnamed = createDrHmacVerifier({ sharedSecret: SECRET });
    assert.equal(
      unnamed.signResponse(GET_HEADER, 200, Buffer.alloc(0)).split('.')[1],
      'peer-module',
    );
  });

  it('accepts a header once', () => {
    const v = verifier();
    assert.equal(v.verify(GET_HEADER, 'GET', GET_PATH), true);
    assert.equal(v.verify(GET_HEADER, 'GET', GET_PATH), false);
  });

  it('refuses another request, body, secret or a malformed header', () => {
    const v = verifier();
    assert.equal(v.verify(GET_HEADER, 'GET', '/containers'), false);
    assert.equal(v.verify(GET_HEADER, 'POST', GET_PATH), false);
    assert.equal(
      v.verify(POST_HEADER, 'POST', '/containers', Buffer.from('{}')),
      false,
    );
    assert.equal(v.verify(undefined, 'GET', GET_PATH), false);
    assert.equal(v.verify('a.b.c', 'GET', GET_PATH), false);
    assert.equal(v.verify(`x.site-a.${NONCE}.00`, 'GET', GET_PATH), false);
    assert.equal(v.verify(GET_HEADER.slice(0, -2), 'GET', GET_PATH), false);
    const other = createDrHmacVerifier({
      sharedSecret: 'other-secret',
      clock: () => NOW,
      monotonicMs: () => 0,
    });
    assert.equal(other.verify(GET_HEADER, 'GET', GET_PATH), false);
  });

  it('refuses a header out of the window or of its own node', () => {
    assert.equal(
      verifier({ now: NOW + MAX_SKEW_SECONDS + 1 }).verify(
        GET_HEADER,
        'GET',
        GET_PATH,
      ),
      false,
    );
    assert.equal(
      verifier({ nodeId: 'site-a' }).verify(GET_HEADER, 'GET', GET_PATH),
      false,
    );
  });

  it('refuses a header signed before the start while starting', () => {
    let monotonic = 0;
    const v = verifier({ now: NOW + 10, monotonic: () => monotonic });
    assert.equal(v.verify(GET_HEADER, 'GET', GET_PATH), false);
    monotonic = (MAX_SKEW_SECONDS + 1) * 1000;
    assert.equal(v.verify(GET_HEADER, 'GET', GET_PATH), true);
  });

  it('forgets headers out of the window', () => {
    let now = NOW;
    const v = createDrHmacVerifier({
      sharedSecret: SECRET,
      clock: () => now,
      monotonicMs: () => 0,
    });
    assert.equal(v.verify(GET_HEADER, 'GET', GET_PATH), true);
    now = NOW + MAX_SKEW_SECONDS + 5;
    assert.equal(v.verify(GET_HEADER, 'GET', GET_PATH), false);
  });
});

describe('relayed endpoints', () => {
  it('allows only the update cycle', () => {
    assert.equal(isRelayedEndpoint('GET', '/containers?type=all'), true);
    assert.equal(isRelayedEndpoint('GET', '/health'), true);
    assert.equal(isRelayedEndpoint('GET', '/version'), true);
    assert.equal(isRelayedEndpoint('GET', '/services/service-a/version'), true);
    assert.equal(
      isRelayedEndpoint('GET', '/services/service-a/version/ga'),
      true,
    );
    assert.equal(isRelayedEndpoint('POST', '/containers'), true);
    assert.equal(isRelayedEndpoint('POST', '/services'), false);
    assert.equal(isRelayedEndpoint('DELETE', '/containers'), false);
    assert.equal(isRelayedEndpoint('GET', '/disaster-recovery/setup'), false);
    assert.equal(isRelayedEndpoint('GET', '/services/../version'), false);
  });

  it('allows only the update action', () => {
    assert.equal(isRelayedBodyAllowed('GET', undefined), true);
    assert.equal(isRelayedBodyAllowed('POST', { action: 'update' }), true);
    assert.equal(isRelayedBodyAllowed('POST', { action: 'restart' }), false);
    assert.equal(isRelayedBodyAllowed('POST', null), false);
  });
});

const refusingIntrospector = (): Introspector =>
  ({ introspect: async () => null }) as unknown as Introspector;

const buildApp = async () => {
  const app = Fastify();
  await app.register(authPlugin);
  app.get('/containers', async req => ({
    user: (req as unknown as { currentUser?: unknown }).currentUser,
  }));
  app.post(
    '/containers',
    { preHandler: requireContainerAction() },
    async () => ({ ok: true }),
  );
  app.get('/env', async () => ({ ok: true }));
  app.get('/health', async () => ({ ok: true }));
  return app;
};

describe('authPlugin with a relayed request', () => {
  beforeEach(() => {
    // No DR env file unless a case writes one
    setDrEnvFileReader(async () => undefined);
    // A process started long ago: the start guard is not what these cases test
    setDrProcessStart({
      seconds: Math.floor(Date.now() / 1000) - 120,
      ms: performance.now() - 120_000,
    });
  });

  afterEach(() => {
    resetDrVerifier();
    setDrEnvFileReader();
    setIntrospector(null);
    delete process.env.GS_DR_SHARED_SECRET;
    delete process.env.GS_DR_NODE_ID;
  });

  it('accepts a signed read in place of the user check', async () => {
    resetDrVerifier(verifier());
    setIntrospector(refusingIntrospector());
    const app = await buildApp();

    const response = await app.inject({
      method: 'GET',
      url: GET_PATH,
      headers: {
        'X-GS-DR-Auth': GET_HEADER,
        'X-GS-DR-Relay-User': 'user-a',
        'X-GS-DR-Relay-Role': 'MANAGER',
      },
    });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), {
      user: { username: 'dr-relay:user-a', role: 'EXTERNAL_MODULE' },
    });
    const [ts, signer, nonce, signature] = String(
      response.headers['x-gs-dr-auth'],
    ).split('.');
    assert.equal(
      signature,
      drRelayResponseSignature(
        SECRET,
        { ts, signer, nonce },
        200,
        GET_HEADER,
        response.rawPayload,
      ),
    );
    await app.close();
  });

  it('accepts a signed update, verifying its raw body', async () => {
    resetDrVerifier(verifier());
    const app = await buildApp();

    const response = await app.inject({
      method: 'POST',
      url: '/containers',
      headers: {
        'X-GS-DR-Auth': POST_HEADER,
        'content-type': 'application/json',
      },
      payload: POST_BODY,
    });

    assert.equal(response.statusCode, 200);
    await app.close();
  });

  it('refuses with 413 a relayed body past the cap before reading the rest', async () => {
    resetDrVerifier(verifier());
    const app = await buildApp();
    const chunk = Buffer.alloc(16 * 1024, 0x20);
    const limitChunks = DR_RELAY_BODY_LIMIT_BYTES / chunk.length;
    let pulled = 0;
    // An endless chunked body with no Content-Length: only the cap stops it.
    const endless = new Readable({
      read() {
        pulled += 1;
        this.push(chunk);
      },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/containers',
      headers: {
        'X-GS-DR-Auth': POST_HEADER,
        'content-type': 'application/json',
        'transfer-encoding': 'chunked',
      },
      payload: endless,
    });

    assert.equal(response.statusCode, 413);
    assert.equal(response.headers['x-gs-dr-auth'], undefined);
    // The stream reads a few chunks ahead; the point is that it stops.
    assert.ok(
      pulled <= limitChunks * 4,
      `read ${pulled} chunks of a ${limitChunks}-chunk cap`,
    );
    await app.close();
  });

  it('reads a relayed body of exactly the cap and verifies it', async () => {
    const body = `{"action":"update","ids":["service-a"]}`.padEnd(
      DR_RELAY_BODY_LIMIT_BYTES,
      ' ',
    );
    const signature = drRelaySignature(
      SECRET,
      { ts: String(NOW), signer: 'site-a', nonce: NONCE },
      'POST',
      '/containers',
      Buffer.from(body),
    );
    resetDrVerifier(verifier());
    const app = await buildApp();

    const response = await app.inject({
      method: 'POST',
      url: '/containers',
      headers: {
        'X-GS-DR-Auth': `${NOW}.site-a.${NONCE}.${signature}`,
        'content-type': 'application/json',
      },
      payload: body,
    });

    assert.equal(response.statusCode, 200);
    await app.close();
  });

  it('refuses a replayed or tampered signature with 401', async () => {
    resetDrVerifier(verifier());
    const app = await buildApp();
    const headers = { 'X-GS-DR-Auth': GET_HEADER };

    assert.equal(
      (await app.inject({ method: 'GET', url: GET_PATH, headers })).statusCode,
      200,
    );
    const replayed = await app.inject({
      method: 'GET',
      url: GET_PATH,
      headers,
    });
    assert.equal(replayed.statusCode, 401);
    assert.equal(replayed.headers['x-gs-dr-auth'], undefined);
    await app.close();
  });

  it('refuses a signed body with another action with 403', async () => {
    const body = '{"action":"restart","ids":[]}';
    const signature = drRelaySignature(
      SECRET,
      { ts: String(NOW), signer: 'site-a', nonce: NONCE },
      'POST',
      '/containers',
      Buffer.from(body),
    );
    resetDrVerifier(verifier());
    const app = await buildApp();

    const response = await app.inject({
      method: 'POST',
      url: '/containers',
      headers: {
        'X-GS-DR-Auth': `${NOW}.site-a.${NONCE}.${signature}`,
        'content-type': 'application/json',
      },
      payload: body,
    });

    assert.equal(response.statusCode, 403);
    await app.close();
  });

  it('signs the answer of a relayed /health, which stays open to probes', async () => {
    resetDrVerifier(verifier());
    setIntrospector(refusingIntrospector());
    const app = await buildApp();
    const parts = { ts: String(NOW), signer: 'site-a', nonce: NONCE };
    const header = `${NOW}.site-a.${NONCE}.${drRelaySignature(
      SECRET,
      parts,
      'GET',
      '/health',
      Buffer.alloc(0),
    )}`;

    const relayed = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'X-GS-DR-Auth': header },
    });
    const replayed = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'X-GS-DR-Auth': header },
    });
    const probe = await app.inject({ method: 'GET', url: '/health' });

    assert.equal(relayed.statusCode, 200);
    const [ts, signer, nonce, signature] = String(
      relayed.headers['x-gs-dr-auth'],
    ).split('.');
    assert.equal(
      signature,
      drRelayResponseSignature(
        SECRET,
        { ts, signer, nonce },
        200,
        header,
        relayed.rawPayload,
      ),
    );
    assert.equal(replayed.statusCode, 401);
    assert.equal(probe.statusCode, 200);
    assert.equal(probe.headers['x-gs-dr-auth'], undefined);
    await app.close();
  });

  it('refuses a signed request to another endpoint with 403', async () => {
    resetDrVerifier(verifier());
    const app = await buildApp();

    const response = await app.inject({
      method: 'GET',
      url: '/env',
      headers: { 'X-GS-DR-Auth': GET_HEADER },
    });

    assert.equal(response.statusCode, 403);
    await app.close();
  });

  it('ignores the signature when GS_DR_SHARED_SECRET is unset', async () => {
    resetDrVerifier();
    setIntrospector(refusingIntrospector());
    const app = await buildApp();

    const response = await app.inject({
      method: 'GET',
      url: GET_PATH,
      headers: { 'X-GS-DR-Auth': GET_HEADER },
    });

    assert.equal(response.statusCode, 401);
    await app.close();
  });

  it('reads GS_DR_SHARED_SECRET to turn the signature path on', async () => {
    process.env.GS_DR_SHARED_SECRET = SECRET;
    resetDrVerifier();
    setIntrospector(refusingIntrospector());
    const app = await buildApp();

    const response = await app.inject({
      method: 'GET',
      url: '/env',
      headers: { 'X-GS-DR-Auth': GET_HEADER },
    });

    assert.equal(response.statusCode, 403);
    await app.close();
  });

  // The clock of a verifier the resolver builds is the real one: sign now.
  const signNow = (path: string, nonce: string): string => {
    const ts = String(Math.floor(Date.now() / 1000));
    return `${ts}.site-a.${nonce}.${drRelaySignature(
      SECRET,
      { ts, signer: 'site-a', nonce },
      'GET',
      path,
      Buffer.alloc(0),
    )}`;
  };
  const nonceOf = (n: number): string => n.toString(16).padStart(32, '0');

  it("reads the pair secret and node id from this site's DR env file", async () => {
    resetDrVerifier();
    setDrEnvFileReader(async () => ({
      GS_DR_ENABLED: 'true',
      GS_DR_NODE_ID: 'site-b',
      GS_DR_SHARED_SECRET: SECRET,
    }));
    setIntrospector(refusingIntrospector());
    const app = await buildApp();
    const header = signNow(GET_PATH, nonceOf(1));

    const response = await app.inject({
      method: 'GET',
      url: GET_PATH,
      headers: { 'X-GS-DR-Auth': header },
    });

    assert.equal(response.statusCode, 200);
    const [, signer] = String(response.headers['x-gs-dr-auth']).split('.');
    assert.equal(signer, 'site-b');
    // The same verifier answers the next request: a replay is still refused
    const replayed = await app.inject({
      method: 'GET',
      url: GET_PATH,
      headers: { 'X-GS-DR-Auth': header },
    });
    assert.equal(replayed.statusCode, 401);
    await app.close();
  });

  it('accepts a header signed before the verifier was built, after the process started', async () => {
    const now = Math.floor(Date.now() / 1000);
    setDrProcessStart({ seconds: now - 30, ms: performance.now() - 30_000 });
    resetDrVerifier();
    setDrEnvFileReader(async () => ({
      GS_DR_SHARED_SECRET: SECRET,
      GS_DR_NODE_ID: 'site-b',
    }));
    setIntrospector(refusingIntrospector());
    const app = await buildApp();
    // Signed 10 s ago by a peer, received now: the verifier is built only now
    const ts = String(now - 10);
    const nonce = nonceOf(6);
    const header = `${ts}.site-a.${nonce}.${drRelaySignature(
      SECRET,
      { ts, signer: 'site-a', nonce },
      'GET',
      GET_PATH,
      Buffer.alloc(0),
    )}`;

    const response = await app.inject({
      method: 'GET',
      url: GET_PATH,
      headers: { 'X-GS-DR-Auth': header },
    });

    assert.equal(response.statusCode, 200);
    await app.close();
  });

  it('turns the path off once the DR env file is gone', async () => {
    resetDrVerifier();
    const files = new Map<'current', Record<string, string> | undefined>([
      ['current', { GS_DR_SHARED_SECRET: SECRET, GS_DR_NODE_ID: 'site-b' }],
    ]);
    setDrEnvFileReader(async () => files.get('current'));
    setIntrospector(refusingIntrospector());
    const app = await buildApp();
    const first = await app.inject({
      method: 'GET',
      url: GET_PATH,
      headers: { 'X-GS-DR-Auth': signNow(GET_PATH, nonceOf(2)) },
    });
    assert.equal(first.statusCode, 200);

    files.set('current', undefined);
    const after = await app.inject({
      method: 'GET',
      url: GET_PATH,
      headers: { 'X-GS-DR-Auth': signNow(GET_PATH, nonceOf(3)) },
    });

    // The user check again, which refuses
    assert.equal(after.statusCode, 401);
    assert.equal(after.headers['x-gs-dr-auth'], undefined);
    await app.close();
  });

  it('prefers GS_DR_SHARED_SECRET in the environment to the env file', async () => {
    process.env.GS_DR_SHARED_SECRET = SECRET;
    process.env.GS_DR_NODE_ID = 'site-b';
    resetDrVerifier();
    setDrEnvFileReader(async () => ({
      GS_DR_SHARED_SECRET: 'another-secret',
      GS_DR_NODE_ID: 'site-c',
    }));
    const app = await buildApp();

    const response = await app.inject({
      method: 'GET',
      url: GET_PATH,
      headers: { 'X-GS-DR-Auth': signNow(GET_PATH, nonceOf(4)) },
    });

    assert.equal(response.statusCode, 200);
    const [, signer] = String(response.headers['x-gs-dr-auth']).split('.');
    assert.equal(signer, 'site-b');
    await app.close();
  });

  it('keeps the path off when the env file cannot be read', async () => {
    resetDrVerifier();
    setDrEnvFileReader(async () => {
      throw new Error('EACCES');
    });
    setIntrospector(refusingIntrospector());
    const app = await buildApp();

    const response = await app.inject({
      method: 'GET',
      url: GET_PATH,
      headers: { 'X-GS-DR-Auth': signNow(GET_PATH, nonceOf(5)) },
    });

    assert.equal(response.statusCode, 401);
    await app.close();
  });
});
