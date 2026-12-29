import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { RawComposeFile } from '../../../models/composeFile.model';
import {
  CHANNEL_OVERRIDES_KEY,
  readChannelOverrides,
  validateChannelOverrides,
  withChannelOverrides,
} from './channelOverrides';

const compose = {
  name: 'gs',
  services: {
    'gluesync-core-hub': { image: 'molo17/gluesync-core-hub:2.3.2.4' },
    'gluesync-chronos': { image: 'molo17/gluesync-chronos:0.3.6' },
    'mssql-agent': { image: 'molo17/gluesync-mssql-cdc:2.3.2.4' },
  },
} as unknown as RawComposeFile;

const types: Record<string, string> = {
  'gluesync-core-hub': 'core-hub',
  'gluesync-chronos': 'module',
  'mssql-agent': 'agent',
};
const typeOf = (id: string): string | undefined => types[id];

describe('channel overrides in the compose file', () => {
  it('round-trips through the x- field and keeps the rest of the file', () => {
    const written = withChannelOverrides(compose, {
      'gluesync-chronos': 'beta',
    });

    assert.deepEqual(written[CHANNEL_OVERRIDES_KEY], {
      'gluesync-chronos': 'beta',
    });
    assert.equal(written.services, compose.services);
    assert.equal(written.name, 'gs');
    assert.deepEqual(readChannelOverrides(written), {
      'gluesync-chronos': 'beta',
    });
  });

  it('drops the field when no override is left', () => {
    const written = withChannelOverrides(
      { ...compose, [CHANNEL_OVERRIDES_KEY]: { 'gluesync-chronos': 'beta' } },
      {},
    );
    assert.equal(CHANNEL_OVERRIDES_KEY in written, false);
  });

  it('reads nothing from a file without the field or with junk in it', () => {
    assert.deepEqual(readChannelOverrides(compose), {});
    assert.deepEqual(
      readChannelOverrides({ [CHANNEL_OVERRIDES_KEY]: ['beta'] }),
      {},
    );
    assert.deepEqual(
      readChannelOverrides({
        [CHANNEL_OVERRIDES_KEY]: { a: 'BETA', b: 'nightly', c: 3 },
      }),
      { a: 'beta' },
    );
  });

  it('accepts services of the deployment and drops null or "default"', () => {
    assert.deepEqual(
      validateChannelOverrides(
        {
          'gluesync-chronos': 'Beta',
          'gluesync-core-hub': null,
        },
        compose,
        typeOf,
      ),
      { ok: true, overrides: { 'gluesync-chronos': 'beta' } },
    );
    assert.deepEqual(
      validateChannelOverrides(
        { 'gluesync-chronos': 'default' },
        compose,
        typeOf,
      ),
      { ok: true, overrides: {} },
    );
  });

  it('refuses unknown services, agents and unknown channels, naming each', () => {
    const result = validateChannelOverrides(
      { ghost: 'beta', 'mssql-agent': 'beta', 'gluesync-chronos': 'nightly' },
      compose,
      typeOf,
    );

    assert.equal(result.ok, false);
    const errors = result.ok ? [] : result.errors;
    assert.equal(errors.length, 3);
    assert.match(errors[0], /ghost: no such service/);
    assert.match(
      errors[1],
      /mssql-agent: an agent always runs Core Hub's version/,
    );
    assert.match(errors[2], /nightly is not one of alpha, beta, ga/);
  });

  it('names a map given as a channel as JSON, not [object Object]', () => {
    const result = validateChannelOverrides(
      { 'gluesync-chronos': { channel: 'beta' } },
      compose,
      typeOf,
    );

    assert.equal(result.ok, false);
    const errors = result.ok ? [] : result.errors;
    assert.match(
      errors[0],
      /\{"channel":"beta"\} is not one of alpha, beta, ga/,
    );
  });

  it('refuses a body that is not an object', () => {
    assert.equal(validateChannelOverrides(['beta'], compose, typeOf).ok, false);
    assert.equal(validateChannelOverrides(null, compose, typeOf).ok, false);
  });
});
