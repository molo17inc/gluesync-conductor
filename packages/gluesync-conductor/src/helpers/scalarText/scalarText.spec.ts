import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import scalarText from './scalarText';

describe('scalarText', () => {
  it('writes scalars as String() does', () => {
    assert.equal(scalarText('1.10'), '1.10');
    assert.equal(scalarText(8080), '8080');
    assert.equal(scalarText(false), 'false');
    assert.equal(scalarText(10n), '10');
  });

  it('writes null and undefined by name', () => {
    assert.equal(scalarText(null), 'null');
    assert.equal(scalarText(undefined), 'undefined');
  });

  it('writes a map or a list as JSON, not [object Object]', () => {
    assert.equal(scalarText({ a: 1 }), '{"a":1}');
    assert.equal(scalarText([1, 'x']), '[1,"x"]');
  });

  it('names a value JSON cannot write', () => {
    assert.equal(
      scalarText(() => 1),
      'function',
    );
  });
});
