import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { AgentInfoResponse } from '../../agentInfo/agentInfo.model';
import planComponentUpdate from './planComponentUpdate';

// The backoffice rows of 29 Nov 2026: beta behind GA for both
const chronos = {
  latestVersionGA: '0.3.6',
  latestVersionBeta: '0.1.75',
  latestVersionAlpha: '0.3.7.ab12cd34',
} as AgentInfoResponse;
const coreHub = {
  latestVersionGA: '2.3.2.4',
  latestVersionBeta: '2.3.3.0.66c2d05a26',
  latestVersionAlpha: '',
} as AgentInfoResponse;

const ga = { channel: 'ga' as const, overrides: {}, allowDowngrade: [] };

describe('planComponentUpdate', () => {
  it('reads a component with an override from its own channel only', () => {
    const choice = {
      ...ga,
      overrides: { 'gluesync-chronos': 'alpha' as const },
    };

    assert.deepEqual(
      planComponentUpdate({
        id: 'gluesync-chronos',
        type: 'module',
        running: '0.3.6',
        catalog: chronos,
        choice,
      }),
      {
        id: 'gluesync-chronos',
        channel: 'alpha',
        channelSource: 'override',
        running: '0.3.6',
        target: '0.3.7.ab12cd34',
        order: 'newer',
        decision: 'update',
      },
    );
    // Core Hub stays on the deployment's GA
    const hub = planComponentUpdate({
      id: 'gluesync-core-hub',
      type: 'core-hub',
      running: '2.3.2.4',
      catalog: coreHub,
      choice,
    });
    assert.equal(hub.channel, 'ga');
    assert.equal(hub.decision, 'current');
  });

  it('refuses the beta Chronos that is older than the running GA', () => {
    const plan = planComponentUpdate({
      id: 'gluesync-chronos',
      type: 'module',
      running: '0.3.6',
      catalog: chronos,
      choice: { ...ga, overrides: { 'gluesync-chronos': 'beta' as const } },
    });

    assert.equal(plan.decision, 'downgrade-blocked');
    assert.equal(plan.target, '0.1.75');
    assert.match(
      plan.reason ?? '',
      /0\.1\.75 on the beta channel is older than the running 0\.3\.6/,
    );
    assert.match(plan.reason ?? '', /allowDowngrade: \["gluesync-chronos"\]/);
  });

  it('takes the older version once the caller asked for it', () => {
    const plan = planComponentUpdate({
      id: 'gluesync-chronos',
      type: 'module',
      running: '0.3.6',
      catalog: chronos,
      choice: {
        channel: 'beta',
        overrides: {},
        allowDowngrade: ['gluesync-chronos'],
      },
    });

    assert.equal(plan.decision, 'downgrade');
    assert.equal(plan.reason, undefined);
  });

  it('applies the guard on a plain channel too ("update all" on beta)', () => {
    assert.equal(
      planComponentUpdate({
        id: 'gluesync-chronos',
        running: '0.3.6-debian',
        catalog: chronos,
        choice: 'beta',
      }).decision,
      'downgrade-blocked',
    );
    assert.equal(
      planComponentUpdate({
        id: 'gluesync-core-hub',
        type: 'core-hub',
        running: '2.3.2.4',
        catalog: coreHub,
        choice: 'beta',
      }).decision,
      'update',
    );
  });

  it('has nothing on offer without a catalog row or a version on the channel', () => {
    assert.equal(
      planComponentUpdate({
        id: 'mine',
        running: '1',
        catalog: null,
        choice: 'ga',
      }).decision,
      'not-offered',
    );
    assert.equal(
      planComponentUpdate({
        id: 'gluesync-core-hub',
        running: '2.3.2.4',
        catalog: coreHub,
        choice: 'alpha',
      }).decision,
      'not-offered',
    );
  });

  it('lets a version whose order cannot be told through, and says so', () => {
    const plan = planComponentUpdate({
      id: 'gluesync-chronos',
      running: 'latest',
      catalog: chronos,
      choice: 'ga',
    });

    assert.equal(plan.decision, 'update');
    assert.equal(plan.order, 'unordered');
  });
});
