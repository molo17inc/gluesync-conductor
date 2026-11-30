/* eslint-disable functional/immutable-data -- the spec sets CORE_HUB_NAME, which is process state */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import channelForService, { downgradeAllowed } from './channelForService';

const selection = {
  channel: 'ga' as const,
  overrides: {
    'gluesync-chronos': 'beta' as const,
    'gluesync-core-hub': 'alpha' as const,
  },
  allowDowngrade: ['gluesync-conductor', 'gluesync-core-hub'],
};

const savedName = process.env.CORE_HUB_NAME;
afterEach(() => {
  if (savedName === undefined) {
    delete process.env.CORE_HUB_NAME;
  } else {
    process.env.CORE_HUB_NAME = savedName;
  }
});

describe('channelForService', () => {
  it('takes a component with an override from its own channel', () => {
    assert.deepEqual(channelForService(selection, 'gluesync-chronos'), {
      channel: 'beta',
      source: 'override',
    });
  });

  it("falls back to the deployment's channel without an override", () => {
    assert.deepEqual(channelForService(selection, 'gluesync-conductor'), {
      channel: 'ga',
      source: 'deployment',
    });
    assert.deepEqual(channelForService(selection, 'grafana', 'third-party'), {
      channel: 'ga',
      source: 'deployment',
    });
  });

  it("moves the agents with Core Hub's override", () => {
    assert.deepEqual(
      channelForService(selection, 'gluesync-core-hub', 'core-hub'),
      { channel: 'alpha', source: 'override' },
    );
    assert.deepEqual(channelForService(selection, 'mssql-agent', 'agent'), {
      channel: 'alpha',
      source: 'core-hub',
    });
  });

  it("ignores an agent's own override: it runs Core Hub's version", () => {
    const withAgent = {
      ...selection,
      overrides: { 'mssql-agent': 'beta' as const },
    };
    assert.deepEqual(channelForService(withAgent, 'mssql-agent', 'agent'), {
      channel: 'ga',
      source: 'deployment',
    });
  });

  it('follows a renamed Core Hub service', () => {
    process.env.CORE_HUB_NAME = 'hub';
    const renamed = { ...selection, overrides: { hub: 'beta' as const } };
    assert.equal(channelForService(renamed, 'x', 'core-hub').channel, 'beta');
    assert.equal(channelForService(renamed, 'agent', 'agent').channel, 'beta');
  });

  it('treats a plain channel as every component on it', () => {
    assert.deepEqual(channelForService('beta', 'gluesync-chronos'), {
      channel: 'beta',
      source: 'deployment',
    });
  });
});

describe('downgradeAllowed', () => {
  it('allows only the services the caller listed', () => {
    assert.equal(downgradeAllowed(selection, 'gluesync-conductor'), true);
    assert.equal(downgradeAllowed(selection, 'gluesync-chronos'), false);
    assert.equal(downgradeAllowed('beta', 'gluesync-conductor'), false);
  });

  it("covers the agents with Core Hub's id", () => {
    assert.equal(downgradeAllowed(selection, 'mssql-agent', 'agent'), true);
  });
});
