import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createDevModeCheck } from './coreHubDevMode';

describe('createDevModeCheck', () => {
  it("asks Core Hub's dev-mode setting as the caller", async () => {
    const calls: Array<Readonly<{ url: string; headers: unknown }>> = [];
    const check = createDevModeCheck(
      async (url, headers) => {
        calls.push({ url, headers });
        return { enabled: true };
      },
      () => 'https://core-hub:1717/',
    );

    assert.equal(
      await check({ authorization: 'Bearer t', cookie: 'gs-auth=c' }),
      true,
    );
    assert.deepEqual(calls, [
      {
        url: 'https://core-hub:1717/global-config/dev-mode',
        headers: { Authorization: 'Bearer t', Cookie: 'gs-auth=c' },
      },
    ]);
  });

  it('is off unless Core Hub clearly says it is on', async () => {
    const answers: unknown[] = [
      { enabled: false },
      {},
      null,
      { enabled: 'true' },
    ];
    const results = await Promise.all(
      answers.map(answer =>
        createDevModeCheck(
          async () => answer,
          () => 'http://hub',
        )({}),
      ),
    );

    assert.deepEqual(results, [false, false, false, false]);
  });

  it('is off when Core Hub cannot be asked', async () => {
    const failing = createDevModeCheck(
      async () => {
        throw new Error('ECONNREFUSED');
      },
      () => 'http://hub',
    );
    const unknownHub = createDevModeCheck(
      async () => ({ enabled: true }),
      () => null,
    );

    assert.equal(await failing({}), false);
    assert.equal(await unknownHub({}), false);
  });
});
