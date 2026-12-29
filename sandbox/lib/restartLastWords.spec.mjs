import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { restartLastWords } from './restartLastWords.mjs';

const START = 'SSL is enabled with the following configuration:';
const NODE_WARNING = '(Use `node --trace-warnings ...` to show where the warning was created)';
const WORKING = '{"level":30,"msg":"putting the running pipelines in maintenance mode"}';
const FATAL = '{"level":60,"msg":"Uncaught Exception"}';

const log = (incarnation, ...entries) => entries.map(([ts, line]) => ({ incarnation, ts, line }));

describe('restartLastWords', () => {
  it('does not take the creation of a container for a restart when stderr comes before the banner', () => {
    const lines = log('new', ['10:00:02', NODE_WARNING], ['10:00:01', START], ['10:00:03', WORKING]);

    assert.deepEqual(restartLastWords(lines), []);
  });

  it('reports only the restart when the first start was preceded by stderr', () => {
    const lines = log('new', ['10:00:02', NODE_WARNING], ['10:00:01', START], ['10:00:42', WORKING], ['10:00:44', START]);

    assert.deepEqual(restartLastWords(lines), [[START, WORKING]]);
  });

  it('does not take what the new process writes to stderr for the last words of the old one', () => {
    const lines = log(
      'old',
      ['10:00:00', START],
      ['10:00:05', FATAL],
      ['10:00:06', 'closing'],
      ['10:00:07', '(node:1) Warning: TLS certificate verification is off'],
      ['10:00:08', NODE_WARNING],
      ['10:00:10', 'stderr of the new process, read first'],
      ['10:00:09', START],
    );

    assert.deepEqual(restartLastWords(lines), [[START, FATAL, 'closing']]);
  });

  it('reports a restart in the window of a container created before it', () => {
    const lines = log('old', ['09:00:00', START], ['10:00:05', FATAL], ['10:00:06', START]);

    assert.deepEqual(restartLastWords(lines, '10:00:00'), [[START, FATAL]]);
  });

  it('leaves out the restarts before the window', () => {
    const lines = log('old', ['09:00:00', START], ['09:00:05', FATAL], ['09:00:06', START], ['10:00:01', WORKING]);

    assert.deepEqual(restartLastWords(lines, '10:00:00'), []);
  });

  it('keeps the containers apart, and the banner lines out', () => {
    const lines = [
      ...log('old', ['10:00:00', START], ['10:00:01', WORKING]),
      ...log('new', ['10:00:02', 'SSL certificate verification is DISABLED'], ['10:00:03', START]),
      ...log('old', ['10:00:04', FATAL]),
      ...log('new', ['10:00:05', '- Key file: key.pem'], ['10:00:06', WORKING], ['10:00:07', START]),
    ];

    assert.deepEqual(restartLastWords(lines), [[START, WORKING]]);
  });
});
