import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import decideStandbyUpdate, {
  MAX_PAIR_RUN_ID,
} from './disasterRecoveryStandby';

describe('decideStandbyUpdate', () => {
  it('refuses without a pair run ID, whatever the role', async () => {
    assert.deepEqual(
      await decideStandbyUpdate(undefined, async () => 'STANDBY'),
      { allowed: false },
    );
    assert.deepEqual(await decideStandbyUpdate('  ', async () => 'STANDBY'), {
      allowed: false,
    });
  });

  it('allows a pair step on a STANDBY Core Hub', async () => {
    assert.deepEqual(
      await decideStandbyUpdate('pair-run-1', async () => 'STANDBY'),
      { allowed: true },
    );
  });

  it('refuses a pair step on the active site', async () => {
    const decision = await decideStandbyUpdate(
      'pair-run-1',
      async () => 'ACTIVE',
    );
    assert.equal(decision.allowed, false);
    assert.match(decision.reason ?? '', /ACTIVE, not STANDBY/);
  });

  it('refuses when the role cannot be read', async () => {
    const decision = await decideStandbyUpdate('pair-run-1', () =>
      Promise.reject(new Error('connect ECONNREFUSED')),
    );
    assert.equal(decision.allowed, false);
    assert.match(
      decision.reason ?? '',
      /could not be read: connect ECONNREFUSED/,
    );
  });

  it('refuses an over-long pair run ID before asking anything', async () => {
    const decision = await decideStandbyUpdate(
      'x'.repeat(MAX_PAIR_RUN_ID + 1),
      () => assert.fail('the role must not be read'),
    );
    assert.deepEqual(decision, {
      allowed: false,
      reason: 'pairRunId is too long',
    });
  });

  it('refuses an unknown role', async () => {
    const decision = await decideStandbyUpdate('pair-run-1', async () => '');
    assert.match(decision.reason ?? '', /unknown role, not STANDBY/);
  });
});
