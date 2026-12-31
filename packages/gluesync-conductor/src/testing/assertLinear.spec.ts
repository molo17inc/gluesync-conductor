import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import assertLinear from './assertLinear';

// The CPU readings before and after the work, in microseconds
const cpuReadings = (before: NodeJS.CpuUsage, after: NodeJS.CpuUsage): void => {
  mock.method(process, 'cpuUsage', (previous?: NodeJS.CpuUsage) =>
    previous
      ? {
          user: after.user - previous.user,
          system: after.system - previous.system,
        }
      : before,
  );
};

describe('assertLinear', () => {
  afterEach(() => mock.restoreAll());

  it('returns the result of the work', () => {
    cpuReadings({ user: 9e6, system: 9e6 }, { user: 12e6, system: 10e6 });

    assert.equal(
      assertLinear(() => 'done'),
      'done',
    );
  });

  it('fails when the work used 5 s of CPU, user and system together', () => {
    cpuReadings({ user: 1e6, system: 1e6 }, { user: 4e6, system: 3e6 });

    assert.throws(
      () => assertLinear(() => 'done'),
      /used 5000 ms of CPU: not linear/,
    );
  });
});
