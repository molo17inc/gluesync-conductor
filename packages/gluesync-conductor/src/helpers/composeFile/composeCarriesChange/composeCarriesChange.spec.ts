import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import composeCarriesChange from './composeCarriesChange';

const proxy = (service: object): Record<string, unknown> => ({
  name: 'gluesync',
  services: { 'reverse-proxy': service },
});

describe('composeCarriesChange', () => {
  const before = proxy({ image: 'traefik:1', labels: ['a=1'] });
  const after = proxy({ image: 'traefik:1', labels: ['a=1', 'b=2'] });

  it('is true for the file as the change wrote it, false for the file as it was', () => {
    assert.equal(composeCarriesChange({ before, after, found: after }), true);
    assert.equal(composeCarriesChange({ before, after, found: before }), false);
  });

  it('looks only at what the change touched: another image, label or service does not matter', () => {
    const found = {
      services: {
        'reverse-proxy': { image: 'traefik:2', labels: ['c=3', 'b=2'] },
        other: { image: 'x' },
      },
    };

    assert.equal(composeCarriesChange({ before, after, found }), true);
  });

  it('is false when what the change removed is there', () => {
    assert.equal(
      composeCarriesChange({ before: after, after: before, found: after }),
      false,
    );
    assert.equal(
      composeCarriesChange({ before: after, after: before, found: before }),
      true,
    );
  });

  it('reads labels in the map form too', () => {
    const from = proxy({ labels: { a: '1' } });
    const to = proxy({ labels: { a: '1', b: '2' } });

    assert.equal(
      composeCarriesChange({ before: from, after: to, found: to }),
      true,
    );
    assert.equal(
      composeCarriesChange({ before: from, after: to, found: from }),
      false,
    );
  });

  it('is false when the changed service, or its list, is not in the file', () => {
    assert.equal(composeCarriesChange({ before, after, found: {} }), false);
    assert.equal(
      composeCarriesChange({ before, after, found: proxy({}) }),
      false,
    );
  });

  it('counts a list that was not there before as added', () => {
    const none = proxy({ image: 'traefik:1' });

    assert.equal(
      composeCarriesChange({ before: none, after, found: after }),
      true,
    );
    assert.equal(
      composeCarriesChange({ before: none, after, found: none }),
      false,
    );
  });

  it('is true for any file when the change left the compose file as it was', () => {
    assert.equal(
      composeCarriesChange({ before, after: before, found: {} }),
      true,
    );
  });
});
