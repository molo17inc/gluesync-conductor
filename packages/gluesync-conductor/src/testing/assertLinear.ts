import assert from 'node:assert/strict';

// CPU time, not elapsed time: a busy CI runner makes a test wait, and that must
// not fail it. On the inputs of these specs linear code takes well under a
// second, a pattern that backtracks 20 seconds or more.
const MAX_CPU_MS = 5000;

/**
 * Runs `work` on an input long enough for quadratic code to stand out, and
 * fails when it used more CPU than linear code can.
 * It measures after the work has returned: it cannot stop work that never ends.
 */
const assertLinear = <T>(work: () => T): T => {
  const before = process.cpuUsage();
  const result = work();
  const { user, system } = process.cpuUsage(before);
  const cpuMs = Math.round((user + system) / 1000);

  assert.ok(cpuMs < MAX_CPU_MS, `used ${cpuMs} ms of CPU: not linear`);

  return result;
};

export default assertLinear;
