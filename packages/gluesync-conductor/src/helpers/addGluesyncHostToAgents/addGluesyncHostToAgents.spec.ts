import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import addGluesyncHostToAgents from './addGluesyncHostToAgents';

describe('addGluesyncHostToAgents', () => {
  it('adds GLUESYNC_HOST to an agent and leaves its other entries as written', () => {
    const { services, updatedIds } = addGluesyncHostToAgents(
      {
        'my-couchbase': {
          image: 'molo17/gluesync-couchbase:2.3.0',
          environment: ['PASSED_THROUGH', 'PIN=007'],
        },
      },
      ['my-couchbase'],
      'gluesync-core-hub',
    );

    assert.deepEqual(updatedIds, ['my-couchbase']);
    assert.deepEqual(services['my-couchbase'].environment, [
      'PASSED_THROUGH',
      'PIN=007',
      'GLUESYNC_HOST=gluesync-core-hub',
    ]);
  });

  it('leaves an agent that has GLUESYNC_HOST, even empty, and Core Hub alone', () => {
    const input = {
      'my-couchbase': {
        image: 'molo17/gluesync-couchbase:2.3.0',
        environment: ['GLUESYNC_HOST='],
      },
      'gluesync-core-hub': { image: 'molo17/gluesync-core-hub:2.3.0' },
    };

    const { services, updatedIds } = addGluesyncHostToAgents(
      input,
      ['my-couchbase', 'gluesync-core-hub'],
      'gluesync-core-hub',
    );

    assert.deepEqual(updatedIds, []);
    assert.equal(services, input);
  });
});
