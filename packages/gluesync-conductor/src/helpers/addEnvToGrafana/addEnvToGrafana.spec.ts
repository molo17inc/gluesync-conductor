import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import addEnvToGrafana from './addEnvToGrafana';

describe('addEnvToGrafana', () => {
  it('adds GF_SECURITY_ALLOW_EMBEDDING and leaves the other entries as written', () => {
    const { services, updatedIds } = addEnvToGrafana({
      grafana: {
        image: 'molo17/grafana:12.1.0',
        environment: ['GF_PATHS_DATA', 'GF_SERVER_ROOT_URL=%(protocol)s://x'],
      },
    });

    assert.deepEqual(updatedIds, ['grafana']);
    assert.deepEqual(services.grafana.environment, [
      'GF_PATHS_DATA',
      'GF_SERVER_ROOT_URL=%(protocol)s://x',
      'GF_SECURITY_ALLOW_EMBEDDING=true',
    ]);
  });

  it('changes nothing when embedding is already allowed', () => {
    const input = {
      grafana: {
        image: 'molo17/grafana:12.1.0',
        environment: ['GF_SECURITY_ALLOW_EMBEDDING=true'],
      },
    };

    const { services, updatedIds } = addEnvToGrafana(input);

    assert.deepEqual(updatedIds, []);
    assert.equal(services, input);
  });
});
