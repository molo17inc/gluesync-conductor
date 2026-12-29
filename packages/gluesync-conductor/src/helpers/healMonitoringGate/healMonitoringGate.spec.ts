/* eslint-disable functional/immutable-data, no-param-reassign -- temp files and a recorder for the test */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import YAML from 'yaml';

import loadWithStubs from '../../testing/loadWithStubs';
import type { HealMonitoringGate } from './healMonitoringGate.model';
import { ControlOperationRunningError } from '../controlOperation/controlOperation.errors';
import * as controlOperation from '../controlOperation/controlOperation';

const here = (p: string): string => path.resolve(__dirname, p);

type Recorder = {
  dir: string;
  mode: 'compose' | 'swarm' | undefined;
  recreated: string[];
  failRecreate: string | undefined;
  logs: string[];
  /** Gluesync Control takes the install (and writes this compose file) at the failed recreate */
  controlCompose?: string;
  controlHeld?: boolean;
};

const PRE_GATE = {
  services: {
    'gluesync-core-hub': { image: 'molo17/gluesync-core-hub:2.3.2.4' },
    grafana: {
      image: 'molo17/grafana:13.0.14.dashboard3',
      labels: ['traefik.http.routers.grafana.rule=PathPrefix(`/grafana`)'],
      environment: ['GF_SECURITY_ADMIN_USER=admin'],
    },
    prometheus: {
      image: 'molo17/prometheus:3.8.0',
      labels: [
        'traefik.http.routers.prometheus.rule=PathPrefix(`/prometheus`)',
      ],
    },
  },
};

const composePath = (r: Recorder): string =>
  path.join(r.dir, 'docker-compose.yml');

const load = (r: Recorder): HealMonitoringGate =>
  loadWithStubs<{ default: HealMonitoringGate }>(here('./healMonitoringGate'), {
    [here('../../utils/logger')]: {
      getLogger: () => {
        const log =
          (level: string) =>
          (...args: unknown[]) =>
            r.logs.push(`${level} ${String(args[args.length - 1])}`);
        return {
          info: log('info'),
          warn: log('warn'),
          error: log('error'),
          debug: log('debug'),
        };
      },
    },
    [here('../../utils/docker/getDocker')]: { getDocker: () => ({}) },
    [here('../orchestrator/getOrchestrator/getOrchestrator')]: {
      getDecidedOrchestrator: async () =>
        r.mode ? { mode: r.mode } : undefined,
    },
    [here('../composeFile/composeBackup/composeBackup')]: {
      composeFilePath: () => composePath(r),
      getBackupDir: async () => path.join(r.dir, '.conductor'),
      refreshLastGoodFrom: async () => undefined,
    },
    [here('../composeFile/readComposeFile/readComposeFile')]: {
      readComposeFile: async () =>
        YAML.parse(readFileSync(composePath(r), 'utf8')),
    },
    [here('../composeFile/writeComposeFile/writeComposeFile')]: {
      default: async (json: unknown) =>
        writeFileSync(composePath(r), YAML.stringify(json)),
    },
    [here('../controlOperation/controlOperation')]: {
      ...controlOperation,
      assertNoControlOperation: (file: string) => {
        if (r.controlHeld) {
          throw new ControlOperationRunningError(
            file,
            'update',
            '2026-12-21T10:00:00.000Z',
          );
        }
      },
    },
    [here('../healProxyErrorPages/healProxyErrorPages')]: {
      oneAtATime: <T>(task: () => Promise<T>, onError: (e: unknown) => T) =>
        task().catch(onError),
      recreateService: async (service: string) => {
        r.recreated.push(service);
        if (r.failRecreate === service) {
          if (r.controlCompose !== undefined) {
            r.controlHeld = true;
            writeFileSync(composePath(r), r.controlCompose);
          }
          throw new Error('compose exploded');
        }
      },
    },
  }).default;

const onDisk = (r: Recorder): any =>
  YAML.parse(readFileSync(composePath(r), 'utf8'));

describe('healMonitoringGate', () => {
  let r: Recorder;

  beforeEach(() => {
    r = {
      dir: mkdtempSync(path.join(tmpdir(), 'gate-')),
      mode: 'compose',
      recreated: [],
      failRecreate: undefined,
      logs: [],
    };
    writeFileSync(composePath(r), YAML.stringify(PRE_GATE));
  });
  afterEach(() => rmSync(r.dir, { recursive: true, force: true }));

  it('adds the gate, recreates Prometheus then Grafana, and changes nothing the second time', async () => {
    const heal = load(r);
    const outcome = await heal({ reason: 'startup' });

    assert.equal(outcome.action, 'add');
    assert.deepEqual(r.recreated, ['prometheus', 'grafana']);
    const compose = onDisk(r);
    assert.ok(
      compose.services.grafana.labels.includes(
        'traefik.http.routers.grafana.middlewares=grafana-auth',
      ),
    );
    assert.ok(
      compose.services.prometheus.labels.includes(
        'traefik.http.routers.prometheus.middlewares=prometheus-auth',
      ),
    );
    assert.ok(
      compose.services.grafana.environment.includes(
        'GF_AUTH_ANONYMOUS_ENABLED=true',
      ),
    );
    const backup = readFileSync(
      path.join(outcome.backupDir ?? '', 'docker-compose.yml'),
      'utf8',
    );
    assert.deepEqual(YAML.parse(backup), PRE_GATE);

    r.recreated = [];
    const second = await load(r)({ reason: 'startup' });
    assert.equal(second.action, 'none');
    assert.deepEqual(r.recreated, []);
  });

  it('puts the compose file back when a recreate fails, and recreates from it again', async () => {
    r.failRecreate = 'grafana';
    const outcome = await load(r)({ reason: 'startup' });

    assert.equal(outcome.action, 'skip');
    assert.deepEqual(onDisk(r), PRE_GATE);
    assert.deepEqual(r.recreated, [
      'prometheus',
      'grafana',
      'prometheus',
      'grafana',
    ]);
    assert.ok(r.logs.some(l => l.includes('compose file restored')));
  });

  it('leaves the compose file to Gluesync Control when it took the install during the failed recreate, and recreates nothing again', async () => {
    const controls =
      'services:\n  gluesync-core-hub:\n    image: molo17/gluesync-core-hub:2.3.3.2\n';
    r.failRecreate = 'grafana';
    r.controlCompose = controls;

    const outcome = await load(r)({ reason: 'startup' });

    assert.equal(outcome.action, 'skip');
    assert.ok(
      outcome.action === 'skip' &&
        !/compose file restored/.test(outcome.reason) &&
        /Gluesync Control/.test(outcome.reason),
      JSON.stringify(outcome),
    );
    assert.equal(readFileSync(composePath(r), 'utf8'), controls);
    assert.deepEqual(r.recreated, ['prometheus', 'grafana']);
    assert.ok(
      r.logs.some(l => l.includes('Gluesync Control is running')),
      r.logs.join('\n'),
    );
  });

  it('leaves Docker Swarm stacks alone and says what to do', async () => {
    r.mode = 'swarm';
    const outcome = await load(r)({ reason: 'startup' });
    assert.equal(outcome.action, 'skip');
    assert.deepEqual(onDisk(r), PRE_GATE);
    assert.ok(r.logs.some(l => l.includes('by hand')));
  });

  it('does nothing before the Docker mode is known, or without a Core Hub service', async () => {
    r.mode = undefined;
    assert.equal((await load(r)({ reason: 'startup' })).action, 'skip');
    r.mode = 'compose';
    writeFileSync(
      composePath(r),
      YAML.stringify({ services: { grafana: PRE_GATE.services.grafana } }),
    );
    assert.equal((await load(r)({ reason: 'startup' })).action, 'skip');
    assert.deepEqual(r.recreated, []);
  });

  it('reports a kit with no Grafana or Prometheus route and touches nothing', async () => {
    writeFileSync(
      composePath(r),
      YAML.stringify({ services: { 'gluesync-core-hub': {} } }),
    );
    const outcome = await load(r)({ reason: 'startup' });
    assert.deepEqual(outcome, {
      action: 'none',
      reason: 'no Grafana or Prometheus route',
    });
  });

  it('logs a service left alone because of its own middleware, and still gates the other', async () => {
    const custom = structuredClone(PRE_GATE);
    custom.services.grafana.labels.push(
      'traefik.http.routers.grafana.middlewares=sso@file',
    );
    writeFileSync(composePath(r), YAML.stringify(custom));
    const outcome = await load(r)({ reason: 'startup' });
    assert.equal(outcome.action, 'add');
    assert.deepEqual(r.recreated, ['prometheus']);
    assert.ok(r.logs.some(l => l.startsWith('warn') && l.includes('sso@file')));
    assert.ok(
      !onDisk(r).services.grafana.environment.includes(
        'GF_AUTH_ANONYMOUS_ENABLED=true',
      ),
    );
  });

  it('reads the env_file(s) next to the compose file: SSL_ENABLED and anonymous settings set there are honoured', async () => {
    const withEnvFiles = structuredClone(PRE_GATE) as any;
    withEnvFiles.services['gluesync-core-hub'].env_file = [
      { path: '.env', required: false },
      { path: 'missing.env', required: false },
    ];
    withEnvFiles.services.grafana.env_file = '.env';
    writeFileSync(composePath(r), YAML.stringify(withEnvFiles));
    writeFileSync(
      path.join(r.dir, '.env'),
      'SSL_ENABLED=false\nGF_AUTH_ANONYMOUS_ENABLED=false\n',
    );

    const outcome = await load(r)({ reason: 'startup' });
    assert.equal(outcome.action, 'add');
    const { grafana } = onDisk(r).services;
    assert.ok(
      grafana.labels.includes(
        'traefik.http.middlewares.grafana-auth.forwardauth.address=http://gluesync-core-hub:1717/authentication/me',
      ),
    );
    assert.deepEqual(grafana.environment, [
      'GF_SECURITY_ADMIN_USER=admin',
      'GF_AUTH_ANONYMOUS_ORG_ROLE=Viewer',
    ]);
  });

  it('warns that recreating Grafana loses what was made in its UI when its data dir is on no volume', async () => {
    await load(r)({ reason: 'startup' });
    assert.ok(
      r.logs.some(
        l =>
          l.startsWith('warn') &&
          l.includes('grafana') &&
          l.includes('/var/lib/grafana'),
      ),
    );

    const persisted = structuredClone(PRE_GATE) as any;
    persisted.services.grafana.volumes = ['grafana-data:/var/lib/grafana'];
    writeFileSync(composePath(r), YAML.stringify(persisted));
    r.logs = [];
    await load(r)({ reason: 'startup' });
    assert.ok(!r.logs.some(l => l.includes('/var/lib/grafana')));
  });

  it('never throws: an unexpected error is logged as a failed heal', async () => {
    writeFileSync(composePath(r), ': not yaml : [');
    const outcome = await load(r)({ reason: 'startup' });
    assert.deepEqual(outcome, { action: 'skip', reason: 'failed' });
  });
});
