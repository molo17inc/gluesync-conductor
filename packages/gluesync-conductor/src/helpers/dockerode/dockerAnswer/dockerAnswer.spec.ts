import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { describe, it } from 'node:test';

import answerWithin from './dockerAnswer';

describe('answerWithin', () => {
  it('gives the answer and leaves nothing on the signal', async () => {
    const { signal } = new AbortController();

    assert.equal(await answerWithin(async () => 'up', signal), 'up');
    assert.equal(getEventListeners(signal, 'abort').length, 0);
  });

  it('rejects with the reason once the signal fires', async () => {
    const controller = new AbortController();
    const answer = answerWithin(
      () =>
        new Promise(() => {
          /* never */
        }),
      controller.signal,
    );
    controller.abort(new Error('over'));

    await assert.rejects(answer, { message: 'over' });
  });

  it('asks nothing when the limit is already over', async () => {
    const asked: string[] = [];

    await assert.rejects(
      answerWithin(
        async () => {
          asked.push('asked');
        },
        AbortSignal.abort(new Error('over')),
      ),
      { message: 'over' },
    );
    assert.deepEqual(asked, []);
  });
});
