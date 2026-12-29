import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { drainsPipelinesFor } from './pipelineMaintenance';

const ENV = 'UPDATE_PIPELINE_MAINTENANCE';

describe('drainsPipelinesFor', () => {
  afterEach(() => {
    // eslint-disable-next-line functional/immutable-data -- test isolation
    delete process.env[ENV];
  });

  it('drains before a Core Hub update by default', () => {
    assert.equal(drainsPipelinesFor(false), true);
  });

  it('never drains on the standby site of a pair, whose Core Hub serves no API', () => {
    assert.equal(drainsPipelinesFor(true), false);
  });

  it('does not drain when pipeline maintenance is turned off', () => {
    // eslint-disable-next-line functional/immutable-data -- test setup
    process.env[ENV] = 'false';
    assert.equal(drainsPipelinesFor(false), false);
  });
});
