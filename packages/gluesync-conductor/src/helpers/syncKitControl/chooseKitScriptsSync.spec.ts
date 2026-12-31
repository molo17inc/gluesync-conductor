import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import chooseKitScriptsSync from './chooseKitScriptsSync';

const LINUX_COMPOSE = {
  isWindows: false,
  mode: 'compose',
  basePathFinal: true,
  env: {},
} as const;

describe('chooseKitScriptsSync', () => {
  it('delivers Gluesync Control on Linux with Compose', () => {
    assert.equal(chooseKitScriptsSync(LINUX_COMPOSE), 'control');
  });

  it('keeps the collect-logs script on Windows and on Swarm', () => {
    assert.equal(
      chooseKitScriptsSync({ ...LINUX_COMPOSE, isWindows: true }),
      'collect-logs',
    );
    assert.equal(
      chooseKitScriptsSync({ ...LINUX_COMPOSE, mode: 'swarm' }),
      'collect-logs',
    );
  });

  it('waits while the orchestrator or the kit folder on the host is unknown', () => {
    assert.equal(
      chooseKitScriptsSync({ ...LINUX_COMPOSE, mode: undefined }),
      'undecided',
    );
    assert.equal(
      chooseKitScriptsSync({ ...LINUX_COMPOSE, basePathFinal: false }),
      'undecided',
    );
  });

  ['false', ' FALSE '].forEach(value => {
    it(`KIT_CONTROL_SYNC="${value}" keeps the kit scripts, whatever Docker answers`, () => {
      const env = { KIT_CONTROL_SYNC: value };

      assert.equal(
        chooseKitScriptsSync({ ...LINUX_COMPOSE, env }),
        'collect-logs',
      );
      assert.equal(
        chooseKitScriptsSync({ ...LINUX_COMPOSE, mode: undefined, env }),
        'collect-logs',
      );
    });
  });

  ['true', ''].forEach(value => {
    it(`KIT_CONTROL_SYNC="${value}" is the default`, () => {
      assert.equal(
        chooseKitScriptsSync({
          ...LINUX_COMPOSE,
          env: { KIT_CONTROL_SYNC: value },
        }),
        'control',
      );
    });
  });
});
