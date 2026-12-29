import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  entryName,
  mergeEntryLists,
  toEntryList,
  withEntry,
} from './composeEntries';

describe('entryName', () => {
  it('is the text before the first =, trimmed', () => {
    assert.equal(entryName(' URL = http://x?a=b'), 'URL');
  });

  it('is the whole entry when it has no value', () => {
    assert.equal(entryName('PASSED_THROUGH'), 'PASSED_THROUGH');
  });
});

describe('toEntryList', () => {
  it('keeps the list form as written', () => {
    assert.deepEqual(toEntryList(['A=007', 'B', 'C=1.10']), [
      'A=007',
      'B',
      'C=1.10',
    ]);
  });

  it('writes the map form as a list, a null value as a bare name', () => {
    assert.deepEqual(
      toEntryList({ A: '007', B: null, C: 0, D: false, E: '' }),
      ['A=007', 'B', 'C=0', 'D=false', 'E='],
    );
  });

  it('writes a map or list value as JSON, never [object Object]', () => {
    assert.deepEqual(toEntryList({ A: { b: 1 }, L: [1, 'x'] }), [
      'A={"b":1}',
      'L=[1,"x"]',
    ]);
  });

  it('is empty for no entries', () => {
    assert.deepEqual(toEntryList(undefined), []);
    assert.deepEqual(toEntryList(null), []);
  });
});

describe('mergeEntryLists', () => {
  it('keeps one entry per name, the later one where the first stood', () => {
    assert.deepEqual(
      mergeEntryLists([['A=1', 'B=2', 'C'], ['B', 'D=4'], ['A=9']]),
      ['A=9', 'B', 'C', 'D=4'],
    );
  });

  it('drops entries without a name', () => {
    assert.deepEqual(mergeEntryLists([['', '=x', 'A=1']]), ['A=1']);
  });
});

describe('withEntry', () => {
  it('appends a name that is not there, leaving the others untouched', () => {
    assert.deepEqual(withEntry(['PASSED_THROUGH', 'PIN=007'], 'HOST', 'h'), [
      'PASSED_THROUGH',
      'PIN=007',
      'HOST=h',
    ]);
  });

  it('replaces a name that is there where it stands', () => {
    assert.deepEqual(withEntry({ HOST: '', PIN: '007' }, 'HOST', 'h'), [
      'HOST=h',
      'PIN=007',
    ]);
  });
});
