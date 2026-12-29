import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import isDockerNotAnswering from './isDockerNotAnswering';

describe('isDockerNotAnswering', () => {
  it('is true for a refused connection and for a time limit', () => {
    [
      Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
      new DOMException('timed out', 'TimeoutError'),
      new DOMException('aborted', 'AbortError'),
    ].forEach(error => assert.equal(isDockerNotAnswering(error), true));
  });

  it('is false for what Docker answered', () => {
    assert.equal(
      isDockerNotAnswering(
        Object.assign(new Error('no such container'), { statusCode: 404 }),
      ),
      false,
    );
  });
});
