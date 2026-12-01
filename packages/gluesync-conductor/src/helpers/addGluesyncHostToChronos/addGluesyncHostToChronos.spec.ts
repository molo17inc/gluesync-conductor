import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import addGluesyncHostToChronos from './addGluesyncHostToChronos';

const HOST = 'https://gluesync-core-hub:1717';

describe('addGluesyncHostToChronos', () => {
  it('adds GLUESYNC_HOST and leaves the other entries as written', () => {
    const { services, updatedIds } = addGluesyncHostToChronos(
      {
        'gluesync-chronos': {
          image: 'molo17/gluesync-chronos:0.3.7',
          environment: ['PASSED_THROUGH', 'VERSION=1.10', 'SSL_ENABLED=true'],
        },
      },
      HOST,
    );

    assert.deepEqual(updatedIds, ['gluesync-chronos']);
    assert.deepEqual(services['gluesync-chronos'].environment, [
      'PASSED_THROUGH',
      'VERSION=1.10',
      'SSL_ENABLED=true',
      `GLUESYNC_HOST=${HOST}`,
    ]);
  });

  it('changes nothing when GLUESYNC_HOST is set', () => {
    const input = {
      'gluesync-chronos': {
        image: 'molo17/gluesync-chronos:0.3.7',
        environment: { GLUESYNC_HOST: 'other', PIN: '007' },
      },
    };

    const { services, updatedIds } = addGluesyncHostToChronos(input, HOST);

    assert.deepEqual(updatedIds, []);
    assert.equal(services, input);
  });
});
