import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import waitAtMost from './waitAtMost';

describe('waitAtMost', () => {
  it('gives what the work resolves to, or its error', async () => {
    assert.equal(await waitAtMost(Promise.resolve('done'), 1000), 'done');
    await assert.rejects(waitAtMost(Promise.reject(new Error('no')), 1000), {
      message: 'no',
    });
  });

  it('gives undefined once the time is over', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const waited = waitAtMost(
      new Promise(() => {
        /* never */
      }),
      1000,
    );
    t.mock.timers.tick(1000);

    assert.equal(await waited, undefined);
  });
});
