import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import type { RawComposeFile } from '../../../../models/composeFile.model';
import loadWithStubs from '../../../../testing/loadWithStubs';
import type { PrepareComposeUpdate } from './prepareComposeUpdate.model';

const here = (p: string): string => path.resolve(__dirname, p);

type CanUpdate = Readonly<{
  success: boolean;
  message: string;
  data?: Readonly<{
    agentVersion: string | null;
    modules: ReadonlyArray<{ id: string; version: string | null }>;
    skipped: ReadonlyArray<{ id: string; reason: string }>;
  }>;
}>;

const load = (canUpdateResult: CanUpdate, allIds: readonly string[] = []) => {
  const checked: Array<readonly string[]> = [];
  const options: unknown[] = [];
  const edited: Array<{ ids: readonly string[]; data: unknown }> = [];
  const prepare = loadWithStubs<{ default: PrepareComposeUpdate }>(
    here('./prepareComposeUpdate'),
    {
      [here('../../../../helpers/canUpdateContainers/canUpdateContainers')]: {
        default: async (
          ids: readonly string[],
          _compose: unknown,
          _channel: unknown,
          canUpdateOptions: unknown,
        ) => {
          checked.push(ids);
          options.push(canUpdateOptions);
          return canUpdateResult;
        },
      },
      [here(
        '../../../../helpers/fetchAllServicesInCompose/fetchAllServicesInCompose',
      )]: { default: () => allIds },
      [here(
        '../../../../helpers/editUpdatedImagesInComposeFile/editUpdateImagesInComposeFile',
      )]: {
        default: async (
          ids: readonly string[],
          _compose: unknown,
          data: unknown,
          editOptions: unknown,
        ) => {
          edited.push({ ids, data });
          options.push(editOptions);
        },
      },
    },
  ).default;
  return { prepare, checked, edited, options };
};

const compose = {
  services: {
    'gluesync-conductor': {
      image: 'c:1',
      labels: ['com.molo17.conductor.type=module'],
    },
    grafana: { image: 'g:1', labels: ['com.molo17.conductor.type=module'] },
    chronos: {
      image: 'ch:1',
      labels: { 'com.molo17.conductor.type': 'module' },
    },
    mysql: { image: 'm:1', labels: ['other=1'] },
    plain: { image: 'p:1' },
  },
} as unknown as RawComposeFile;

const ok = (data: NonNullable<CanUpdate['data']>): CanUpdate => ({
  success: true,
  message: '',
  data,
});

describe('prepareComposeUpdate', () => {
  it('updates the requested services and reports the skipped ones', async () => {
    const data = {
      agentVersion: null,
      modules: [
        { id: 'grafana', version: '9.1' },
        { id: 'chronos', version: null },
        { id: 'redis', version: '7' },
      ],
      skipped: [{ id: 'redis', reason: 'backoffice 404' }],
    };
    const { prepare, checked, edited } = load(ok(data));
    const result = await prepare(
      compose,
      ['grafana', 'chronos', 'redis', 'mysql'],
      'ga',
    );
    assert.deepEqual(result, {
      effectiveIds: ['grafana', 'mysql'],
      skipped: [{ id: 'redis', reason: 'backoffice 404' }],
    });
    assert.deepEqual(checked, [['grafana', 'chronos', 'redis', 'mysql']]);
    assert.deepEqual(edited, [{ ids: ['grafana', 'mysql'], data }]);
  });

  it('updates every labelled service except the conductor when none is requested', async () => {
    const { prepare, checked } = load(
      ok({ agentVersion: null, modules: [], skipped: [] }),
      ['gluesync-conductor', 'grafana', 'chronos', 'mysql', 'plain', 'ghost'],
    );
    const result = await prepare(compose, [], 'ga');
    assert.deepEqual(checked, [['grafana', 'chronos']]);
    assert.deepEqual(result, {
      effectiveIds: ['grafana', 'chronos'],
      skipped: [],
    });
  });

  it('throws the reason when the update cannot go ahead', async () => {
    const { prepare, edited } = load({ success: false, message: 'mismatch' });
    await assert.rejects(
      prepare(compose, ['grafana'], 'ga'),
      /^Error: mismatch$/,
    );
    assert.equal(edited.length, 0);
  });

  it('throws when the check succeeded without data', async () => {
    const { prepare } = load({ success: true, message: 'no data' });
    await assert.rejects(prepare(compose, ['grafana'], 'ga'), /no data/);
  });

  describe('in swarm mode', () => {
    const stack = {
      services: {
        'gluesync-conductor': { image: 'molo17/gluesync-conductor:0.14.0' },
        'gluesync-core-hub': { image: 'molo17/gluesync-core-hub:2.3.0' },
        // Not one label in the stack file: the names and images say what they are
        'gluesync-chronos': { image: 'molo17/gluesync-chronos:0.2.4' },
        grafana: { image: 'molo17/grafana:13.0.1' },
        'mssql-agent': { image: 'molo17/gluesync-mssql-cdc:2.3.0' },
        mine: { image: 'acme/mine:1' },
      },
    } as unknown as RawComposeFile;
    const data = { agentVersion: '2.3.1', modules: [], skipped: [] };

    it('updates every service it can type, except the conductor, when none is requested', async () => {
      const { prepare, checked } = load(
        ok(data),
        Object.keys(stack.services ?? {}),
      );

      const result = await prepare(stack, [], 'ga', { swarm: true });

      assert.deepEqual(checked, [
        ['gluesync-core-hub', 'gluesync-chronos', 'grafana', 'mssql-agent'],
      ]);
      assert.deepEqual(result.effectiveIds, checked[0]);
    });

    it('tells the helpers it is swarm, so they type the same way', async () => {
      const { prepare, options } = load(ok(data));

      await prepare(stack, ['mssql-agent'], 'ga', { swarm: true });

      assert.deepEqual(options, [{ swarm: true }, { swarm: true }]);
    });

    it('keeps the labels as the only source on compose', async () => {
      const { prepare, checked } = load(
        ok(data),
        Object.keys(stack.services ?? {}),
      );

      await prepare(stack, [], 'ga');

      assert.deepEqual(checked, [[]]);
    });
  });
});

describe('prepareComposeUpdate: beforeImagesChange', () => {
  const canUpdate = ok({
    agentVersion: null,
    modules: [
      { id: 'gluesync-core-hub', version: '2' },
      { id: 'grafana', version: '2' },
      { id: 'broken', version: null },
    ],
    skipped: [],
  });

  it('runs with the services that will change, before the compose file is written', async () => {
    const { prepare, edited } = load(canUpdate);
    const seen: Array<{ ids: readonly string[]; editedBefore: number }> = [];

    await prepare(compose, ['gluesync-core-hub', 'grafana', 'broken'], 'ga', {
      beforeImagesChange: async ids => {
        seen.push({ ids, editedBefore: edited.length });
      },
    });

    assert.deepEqual(seen, [
      { ids: ['gluesync-core-hub', 'grafana'], editedBefore: 0 },
    ]);
    assert.equal(edited.length, 1);
  });

  it('a throw stops it: the compose file is not written', async () => {
    const { prepare, edited } = load(canUpdate);

    await assert.rejects(
      prepare(compose, ['gluesync-core-hub'], 'ga', {
        beforeImagesChange: async () => {
          throw new Error('pipelines did not drain');
        },
      }),
      /pipelines did not drain/,
    );
    assert.equal(edited.length, 0);
  });
});

describe('prepareComposeUpdate: downgrade guard', () => {
  const stack = {
    services: {
      'gluesync-core-hub': {
        image: 'molo17/gluesync-core-hub:2.3.3.0',
        labels: ['com.molo17.conductor.type=core-hub'],
      },
      // Behind Core Hub: on its own it would move to the beta
      'mssql-agent': {
        image: 'molo17/gluesync-mssql-cdc:2.3.2.4',
        labels: ['com.molo17.conductor.type=agent'],
      },
      'gluesync-chronos': {
        image: 'molo17/gluesync-chronos:0.3.6-debian',
        labels: ['com.molo17.conductor.type=module'],
      },
      grafana: {
        image: 'molo17/grafana:13.0.14.dashboard3',
        labels: ['com.molo17.conductor.type=third-party'],
      },
      custom: {
        // eslint-disable-next-line no-template-curly-in-string -- a compose interpolation
        image: 'molo17/gluesync-chronos:${CHRONOS_TAG:-0.3.6}',
        labels: ['com.molo17.conductor.type=module'],
      },
    },
  } as unknown as RawComposeFile;

  // "Update all" on beta with the catalog rows of 29 Nov 2026
  const beta = ok({
    agentVersion: '2.3.3.0.66c2d05a26',
    modules: [
      { id: 'gluesync-chronos', version: '0.1.75' },
      { id: 'grafana', version: '13.0.14.dashboard3.develop' },
      { id: 'custom', version: '0.1.75' },
    ],
    skipped: [],
  });
  const ids = [
    'gluesync-core-hub',
    'mssql-agent',
    'gluesync-chronos',
    'grafana',
    'custom',
  ];

  it('leaves out every service whose new version is older, with the reason', async () => {
    const { prepare, edited } = load(beta);
    const result = await prepare(stack, ids, 'beta');

    // A commit build of the running Core Hub release is older too
    assert.deepEqual(
      result.skipped.map(s => s.id),
      ['gluesync-core-hub', 'gluesync-chronos', 'grafana', 'mssql-agent'],
    );
    assert.match(
      result.skipped.find(s => s.id === 'gluesync-chronos')?.reason ?? '',
      /0\.1\.75 on the beta channel is older than the running 0\.3\.6/,
    );
    assert.match(
      result.skipped.find(s => s.id === 'mssql-agent')?.reason ?? '',
      /runs Core Hub's version/,
    );
    // `${CHRONOS_TAG}` is the customer's, never compared nor rewritten here
    assert.deepEqual(result.effectiveIds, ['custom']);
    assert.deepEqual(edited[0].ids, ['custom']);
  });

  it('holds back Core Hub and every agent when one agent is refused, naming it', async () => {
    const twoAgents = {
      services: {
        'gluesync-core-hub': {
          image: 'molo17/gluesync-core-hub:2.3.3.0',
          labels: ['com.molo17.conductor.type=core-hub'],
        },
        // Ahead of the GA row: it would go back
        'mssql-agent': {
          image: 'molo17/gluesync-mssql-cdc:2.3.4.0',
          labels: ['com.molo17.conductor.type=agent'],
        },
        'oracle-agent': {
          image: 'molo17/gluesync-oracle-xstream:2.3.3.0',
          labels: ['com.molo17.conductor.type=agent'],
        },
        'gluesync-chronos': {
          image: 'molo17/gluesync-chronos:0.3.6',
          labels: ['com.molo17.conductor.type=module'],
        },
      },
    } as unknown as RawComposeFile;
    const { prepare } = load(
      ok({
        agentVersion: '2.3.3.1',
        modules: [{ id: 'gluesync-chronos', version: '0.3.7' }],
        skipped: [],
      }),
    );
    const result = await prepare(
      twoAgents,
      ['gluesync-core-hub', 'mssql-agent', 'oracle-agent', 'gluesync-chronos'],
      'ga',
    );

    assert.deepEqual(
      result.skipped.map(s => s.id),
      ['mssql-agent', 'gluesync-core-hub', 'oracle-agent'],
    );
    assert.match(
      result.skipped.find(s => s.id === 'gluesync-core-hub')?.reason ?? '',
      /held back with mssql-agent, which is refused: mssql-agent: 2\.3\.3\.1 on the ga channel is older than the running 2\.3\.4\.0/,
    );
    // The modules are not held back
    assert.deepEqual(result.effectiveIds, ['gluesync-chronos']);
  });

  it('takes an older version the caller asked for', async () => {
    const { prepare } = load(beta);
    const result = await prepare(stack, ids, {
      channel: 'beta',
      overrides: {},
      allowDowngrade: ['gluesync-chronos', 'gluesync-core-hub'],
    });

    assert.deepEqual(
      result.skipped.map(s => s.id),
      ['grafana'],
    );
    assert.deepEqual(result.effectiveIds, [
      'gluesync-core-hub',
      'mssql-agent',
      'gluesync-chronos',
      'custom',
    ]);
  });

  it('names the override channel in the reason', async () => {
    const { prepare } = load(beta);
    const result = await prepare(stack, ['gluesync-chronos'], {
      channel: 'ga',
      overrides: { 'gluesync-chronos': 'beta' },
      allowDowngrade: [],
    });

    assert.match(result.skipped[0]?.reason ?? '', /on the beta channel/);
  });

  it('updates as before when nothing goes back', async () => {
    const { prepare } = load(
      ok({
        agentVersion: '2.3.4.0',
        modules: [
          { id: 'gluesync-chronos', version: '0.3.7' },
          { id: 'grafana', version: '13.0.14.dashboard4' },
        ],
        skipped: [],
      }),
    );
    const result = await prepare(
      stack,
      ['gluesync-core-hub', 'mssql-agent', 'gluesync-chronos', 'grafana'],
      'ga',
    );

    assert.deepEqual(result.skipped, []);
    assert.equal(result.effectiveIds.length, 4);
  });
});
