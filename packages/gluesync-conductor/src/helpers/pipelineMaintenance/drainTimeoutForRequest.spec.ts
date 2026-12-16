import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { drainTimeoutForRequest } from './pipelineMaintenance';

const ENV = 'UPDATE_MAINTENANCE_DRAIN_TIMEOUT_SECONDS';

describe('drainTimeoutForRequest', () => {
  afterEach(() => {
    // eslint-disable-next-line functional/immutable-data -- test isolation
    delete process.env[ENV];
  });

  it('keeps the setting when the request asks for nothing', () => {
    assert.equal(drainTimeoutForRequest(), 300_000);
    // eslint-disable-next-line functional/immutable-data -- test setup
    process.env[ENV] = '120';
    assert.equal(drainTimeoutForRequest(undefined), 120_000);
  });

  it('shortens the drain to what the request asks for', () => {
    assert.equal(drainTimeoutForRequest(90), 90_000);
  });

  it('never lengthens it past the setting', () => {
    assert.equal(drainTimeoutForRequest(900), 300_000);
    // eslint-disable-next-line functional/immutable-data -- test setup
    process.env[ENV] = '60';
    assert.equal(drainTimeoutForRequest(90), 60_000);
  });

  it('ignores a value under the minimum or not a number', () => {
    assert.equal(drainTimeoutForRequest(5), 300_000);
    assert.equal(drainTimeoutForRequest(Number.NaN), 300_000);
  });
});
