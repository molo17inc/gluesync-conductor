import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { AgentInfoResponse } from '../../helpers/agentInfo/agentInfo.model';
import { CHANNEL_OVERRIDES_KEY } from '../../helpers/releaseChannel/channelOverrides/channelOverrides';
import type { RawComposeFile } from '../../models/composeFile.model';
import buildUpdateChannelsView from './buildUpdateChannelsView';

const composeJson = {
  services: {
    'gluesync-core-hub': {},
    'gluesync-conductor': {},
    'gluesync-chronos': {},
    grafana: {},
    postgres: {},
  },
  [CHANNEL_OVERRIDES_KEY]: { 'gluesync-chronos': 'beta' },
} as unknown as RawComposeFile;

const types: Record<string, string> = {
  'gluesync-core-hub': 'core-hub',
  'gluesync-conductor': 'module',
  'gluesync-chronos': 'module',
  grafana: 'third-party',
};
const running: Record<string, string> = {
  'gluesync-core-hub': '2.3.2.4',
  'gluesync-conductor': '0.14.6',
  'gluesync-chronos': '0.3.6',
  grafana: '13.0.14.dashboard3',
};
const catalog: Record<string, Partial<AgentInfoResponse>> = {
  'gluesync-core-hub': {
    latestVersionGA: '2.3.2.4',
    latestVersionBeta: '2.3.3.0.66c2d05a26',
  },
  'gluesync-conductor': {
    latestVersionGA: '0.14.6',
    latestVersionBeta: '0.14.2.6',
  },
  'gluesync-chronos': {
    latestVersionGA: '0.3.6',
    latestVersionBeta: '0.3.7.ab12cd34',
  },
};

const build = (devMode: boolean) =>
  buildUpdateChannelsView({
    composeJson,
    devMode,
    releaseChannel: 'ga',
    serviceTypeOf: id => types[id],
    running: async id => running[id] ?? null,
    catalog: async id => {
      const row = catalog[id];
      if (!row) {
        throw new Error(`${id} is not published`);
      }
      return row as AgentInfoResponse;
    },
  });

describe('buildUpdateChannelsView', () => {
  it('in dev mode: Chronos from beta, everything else on GA', async () => {
    const view = await build(true);

    assert.equal(view.overridesApplied, true);
    assert.deepEqual(view.overrides, { 'gluesync-chronos': 'beta' });
    assert.deepEqual(
      view.components.map(c => [c.id, c.channel, c.decision]),
      [
        ['gluesync-core-hub', 'ga', 'current'],
        ['gluesync-conductor', 'ga', 'current'],
        ['gluesync-chronos', 'beta', 'update'],
        ['grafana', 'ga', 'not-offered'],
      ],
    );
    assert.equal(
      view.components.find(c => c.id === 'grafana')?.catalogError,
      'grafana is not published',
    );
  });

  it('lists the saved overrides but applies none while dev mode is off', async () => {
    const view = await build(false);

    assert.equal(view.devMode, false);
    assert.equal(view.overridesApplied, false);
    assert.deepEqual(view.overrides, { 'gluesync-chronos': 'beta' });
    const chronos = view.components.find(c => c.id === 'gluesync-chronos');
    assert.equal(chronos?.channel, 'ga');
    assert.equal(chronos?.channelSource, 'deployment');
  });

  it('shows the beta Conductor row as a refused downgrade', async () => {
    const view = await buildUpdateChannelsView({
      composeJson: {
        ...composeJson,
        [CHANNEL_OVERRIDES_KEY]: { 'gluesync-conductor': 'beta' },
      },
      devMode: true,
      releaseChannel: 'ga',
      serviceTypeOf: id => types[id],
      running: async id => running[id] ?? null,
      catalog: async id => catalog[id] as AgentInfoResponse,
    });
    const conductor = view.components.find(c => c.id === 'gluesync-conductor');

    assert.equal(conductor?.decision, 'downgrade-blocked');
    assert.equal(conductor?.target, '0.14.2.6');
    assert.equal(conductor?.order, 'older');
  });
});
