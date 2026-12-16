import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import dockerImageLookup from './dockerImageLookup';

type Lookups = Readonly<{
  inspect: () => Promise<unknown>;
  distribution: () => Promise<unknown>;
}>;

const fakeDocker = (lookups: Lookups, asked: string[] = []) =>
  ({
    getImage: (name: string) => {
      asked.push(name);
      return lookups;
    },
  }) as never;

const ok = async () => ({});
const fail = async () => {
  throw new Error('nope');
};

describe('dockerImageLookup', () => {
  it('finds the image present locally, without asking the registry', async () => {
    let registryAsked = false;
    const result = await dockerImageLookup(
      'molo17/gluesync-chronos:0.3.2-debian',
      {
        docker: fakeDocker({
          inspect: ok,
          distribution: async () => {
            registryAsked = true;
          },
        }),
      },
    );

    assert.equal(result, 'found');
    assert.equal(registryAsked, false);
  });

  it('falls back to the registry lookup through the daemon', async () => {
    const asked: string[] = [];
    const result = await dockerImageLookup(
      'molo17/gluesync-chronos:0.3.2-debian',
      {
        docker: fakeDocker({ inspect: fail, distribution: ok }, asked),
      },
    );

    assert.equal(result, 'found');
    assert.deepEqual(asked, [
      'molo17/gluesync-chronos:0.3.2-debian',
      'molo17/gluesync-chronos:0.3.2-debian',
    ]);
  });

  it('cannot tell when the registry lookup fails without saying the tag is missing', async () => {
    assert.equal(
      await dockerImageLookup('molo17/gluesync-chronos:0.3.1-debian', {
        docker: fakeDocker({ inspect: fail, distribution: fail }),
      }),
      'unknown',
    );
  });

  it('cannot tell when the lookup does not answer in time', async () => {
    assert.equal(
      await dockerImageLookup('molo17/gluesync-chronos:0.3.2-debian', {
        docker: fakeDocker({
          inspect: fail,
          distribution: () =>
            new Promise(() => {
              // never settles
            }),
        }),
        timeoutMs: 20,
      }),
      'unknown',
    );
  });

  it("reads the daemon's manifest unknown as missing, and nothing else", async () => {
    // What the daemon answers when the registry has no such tag
    const manifestUnknown = Object.assign(
      new Error(
        '(HTTP code 404) unexpected - manifest unknown: manifest unknown ',
      ),
      { statusCode: 404 },
    );
    const unreachable = Object.assign(
      new Error(
        '(HTTP code 500) server error - Get "https://localhost:5000/v2/": context deadline exceeded ',
      ),
      { statusCode: 500 },
    );
    const unauthorized = Object.assign(
      new Error(
        '(HTTP code 401) unexpected - unauthorized: authentication required ',
      ),
      { statusCode: 401 },
    );
    const lookup = (distribution: () => Promise<unknown>) =>
      dockerImageLookup(
        'localhost:5000/molo17/gluesync-core-hub:2.3.1-debian',
        {
          docker: fakeDocker({ inspect: fail, distribution }),
        },
      );

    assert.equal(await lookup(ok), 'found');
    assert.equal(
      await lookup(async () => {
        throw manifestUnknown;
      }),
      'missing',
    );
    assert.equal(
      await lookup(async () => {
        throw unreachable;
      }),
      'unknown',
    );
    assert.equal(
      await lookup(async () => {
        throw unauthorized;
      }),
      'unknown',
    );
    assert.equal(
      await dockerImageLookup('molo17/x:1-debian', {
        docker: fakeDocker({
          inspect: fail,
          distribution: () =>
            new Promise(() => {
              // never settles
            }),
        }),
        timeoutMs: 20,
      }),
      'unknown',
    );
  });
});
