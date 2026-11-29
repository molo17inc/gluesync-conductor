import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CHANNEL_OVERRIDES_KEY } from '../channelOverrides/channelOverrides';
import resolveUpdateChannels from './resolveUpdateChannels';

const withOverrides = {
  [CHANNEL_OVERRIDES_KEY]: { 'gluesync-chronos': 'beta' },
};

describe('resolveUpdateChannels', () => {
  it('applies the saved overrides while dev mode is on', async () => {
    const result = await resolveUpdateChannels(
      'ga',
      withOverrides,
      async () => true,
      ['gluesync-chronos'],
    );

    assert.deepEqual(result, {
      selection: {
        channel: 'ga',
        overrides: { 'gluesync-chronos': 'beta' },
        allowDowngrade: ['gluesync-chronos'],
      },
      overridesIgnored: false,
    });
  });

  it('leaves them out, and says so, while dev mode is off', async () => {
    const result = await resolveUpdateChannels(
      'ga',
      withOverrides,
      async () => false,
    );

    assert.deepEqual(result.selection.overrides, {});
    assert.equal(result.overridesIgnored, true);
  });

  it('does not ask Core Hub about dev mode when nothing is overridden', async () => {
    const asked: string[] = [];
    const result = await resolveUpdateChannels('beta', {}, async () => {
      asked.push('dev mode');
      return true;
    });

    assert.deepEqual(asked, []);
    assert.deepEqual(result, {
      selection: { channel: 'beta', overrides: {}, allowDowngrade: [] },
      overridesIgnored: false,
    });
  });
});
