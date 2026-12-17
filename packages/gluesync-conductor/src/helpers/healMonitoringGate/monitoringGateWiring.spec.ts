import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  GRAFANA_ANONYMOUS_ENV,
  OPT_OUT_LABEL,
  WIRING_IN_PLACE,
  applyMonitoringGate,
  coreHubAuthAddress,
  envFilePaths,
  envMap,
  gateLabels,
  keepsGrafanaData,
  planMonitoringGate,
  routersFor,
} from './monitoringGateWiring';

const ADDRESS = 'https://gluesync-core-hub:1717/authentication/me';

// The Grafana and Prometheus services of a kit made before v0.0.302
const preGateKit = (
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, any> => ({
  services: {
    'gluesync-core-hub': {
      image: 'molo17/gluesync-core-hub:2.3.2.4',
      environment: ['SSL_ENABLED=true'],
      labels: ['traefik.http.routers.corehub.rule=PathPrefix(`/`)'],
    },
    prometheus: {
      image: 'molo17/prometheus:3.8.0',
      labels: [
        'traefik.enable=true',
        'traefik.http.routers.prometheus.rule=PathPrefix(`/prometheus`)',
        'traefik.http.routers.prometheus.service=prometheus',
      ],
    },
    grafana: {
      image: 'molo17/grafana:13.0.14.dashboard3',
      labels: [
        'traefik.enable=true',
        'traefik.http.routers.grafana.rule=PathPrefix(`/grafana`)',
        'traefik.http.routers.grafana.service=grafana',
      ],
      environment: [
        'GF_SECURITY_ADMIN_USER=admin',
        'GF_SECURITY_ALLOW_EMBEDDING=true',
      ],
    },
    ...overrides,
  },
});

const byService = (plan: ReturnType<typeof planMonitoringGate>) =>
  Object.fromEntries(plan.services.map(s => [s.service, s]));

describe('routersFor', () => {
  it('finds the router whose rule serves the path, in any quoting', () => {
    assert.deepEqual(
      routersFor(
        { 'traefik.http.routers.g.rule': 'PathPrefix(`/grafana`)' },
        '/grafana',
      ),
      ['g'],
    );
    assert.deepEqual(
      routersFor(
        { 'traefik.http.routers.g.rule': 'PathPrefix("/grafana/")' },
        '/grafana',
      ),
      ['g'],
    );
    assert.deepEqual(
      routersFor(
        {
          'traefik.http.routers.g.rule': 'Host(`x`) && PathPrefix(`/grafana`)',
        },
        '/grafana',
      ),
      ['g'],
    );
  });

  it('finds every router that serves the path', () => {
    assert.deepEqual(
      routersFor(
        {
          'traefik.http.routers.g.rule': 'PathPrefix(`/grafana`)',
          'traefik.http.routers.other.rule': 'PathPrefix(`/other`)',
          'traefik.http.routers.g-lan.rule':
            'Host(`lan`) && PathPrefix(`/grafana`)',
        },
        '/grafana',
      ),
      ['g', 'g-lan'],
    );
  });

  it('does not take another path that starts the same way', () => {
    assert.deepEqual(
      routersFor(
        { 'traefik.http.routers.g.rule': 'PathPrefix(`/grafana2`)' },
        '/grafana',
      ),
      [],
    );
    assert.deepEqual(
      routersFor(
        { 'traefik.http.routers.c.rule': 'PathPrefix(`/`)' },
        '/grafana',
      ),
      [],
    );
  });
});

describe('envMap', () => {
  it('reads the map form, a null value as empty and a map value as JSON', () => {
    assert.deepEqual(envMap({ A: '1.10', B: null, C: 8, D: { e: 1 } }), {
      A: '1.10',
      B: '',
      C: '8',
      D: '{"e":1}',
    });
  });
});

describe('envFilePaths', () => {
  it('reads the string, list and long forms, in order', () => {
    assert.deepEqual(envFilePaths('.env'), ['.env']);
    assert.deepEqual(
      envFilePaths([
        '.env',
        { path: '/opt/gluesync-conductor/root-folder/.env', required: false },
        { required: false },
        '',
      ]),
      ['.env', '/opt/gluesync-conductor/root-folder/.env'],
    );
    assert.deepEqual(envFilePaths(undefined), []);
  });
});

describe('keepsGrafanaData', () => {
  it('sees a volume on the data dir, in short or long form', () => {
    assert.ok(
      keepsGrafanaData({ volumes: ['grafana-data:/var/lib/grafana'] } as never),
    );
    assert.ok(
      keepsGrafanaData({ volumes: ['./g:/var/lib/grafana/:rw'] } as never),
    );
    assert.ok(
      keepsGrafanaData({ volumes: [String.raw`./g:C:\grafana\data`] } as never),
    );
    assert.ok(
      keepsGrafanaData({
        volumes: [{ type: 'volume', target: '/var/lib/grafana' }],
      } as never),
    );
  });

  it('does not take the provisioning folder of the kits for it', () => {
    assert.ok(
      !keepsGrafanaData({
        volumes: ['./grafana:/etc/grafana/provisioning'],
      } as never),
    );
    assert.ok(
      !keepsGrafanaData({
        volumes: [String.raw`./grafana:C:\grafana\conf\provisioning`],
      } as never),
    );
    assert.ok(!keepsGrafanaData({} as never));
  });
});

describe('coreHubAuthAddress', () => {
  it('reads SSL_ENABLED from the env_file when environment does not set it', () => {
    const fromFile = preGateKit({
      'gluesync-core-hub': { env_file: ['.env'] },
    });
    assert.equal(
      coreHubAuthAddress(fromFile, 'gluesync-core-hub', {
        'gluesync-core-hub': { SSL_ENABLED: 'false' },
      }),
      'http://gluesync-core-hub:1717/authentication/me',
    );
    // environment wins over the env_file, as in compose
    assert.equal(
      coreHubAuthAddress(preGateKit(), 'gluesync-core-hub', {
        'gluesync-core-hub': { SSL_ENABLED: 'false' },
      }),
      ADDRESS,
    );
  });

  it('uses https unless Core Hub runs without TLS', () => {
    assert.equal(
      coreHubAuthAddress(preGateKit(), 'gluesync-core-hub'),
      ADDRESS,
    );
    const plain = preGateKit({
      'gluesync-core-hub': { environment: { SSL_ENABLED: 'false' } },
    });
    assert.equal(
      coreHubAuthAddress(plain, 'gluesync-core-hub'),
      'http://gluesync-core-hub:1717/authentication/me',
    );
  });
});

describe('planMonitoringGate and applyMonitoringGate', () => {
  it('adds the gate to both routes and anonymous Viewer to Grafana, then has nothing left to do', () => {
    const compose = preGateKit();
    const plan = planMonitoringGate(compose, 'gluesync-core-hub');
    const s = byService(plan);

    assert.equal(plan.address, ADDRESS);
    assert.equal(s.grafana.action, 'add');
    assert.equal(s.prometheus.action, 'add');
    assert.deepEqual(
      s.prometheus.action === 'add' && s.prometheus.missingEnv,
      [],
    );
    assert.deepEqual(
      s.grafana.action === 'add' && s.grafana.missingEnv,
      Object.keys(GRAFANA_ANONYMOUS_ENV),
    );

    const next = applyMonitoringGate(compose, plan);
    ['grafana', 'prometheus'].forEach(router => {
      Object.entries(gateLabels(router, ADDRESS)).forEach(([key, value]) => {
        assert.ok(
          next.services?.[router]?.labels?.includes(`${key}=${value}`),
          `${router} lacks ${key}`,
        );
      });
    });
    assert.deepEqual(next.services?.grafana?.environment, [
      'GF_SECURITY_ADMIN_USER=admin',
      'GF_SECURITY_ALLOW_EMBEDDING=true',
      'GF_AUTH_ANONYMOUS_ENABLED=true',
      'GF_AUTH_ANONYMOUS_ORG_ROLE=Viewer',
    ]);
    // The original is not changed, and other services are untouched
    assert.equal(compose.services.grafana.labels.length, 3);
    assert.deepEqual(
      next.services?.['gluesync-core-hub'],
      compose.services['gluesync-core-hub'],
    );

    const again = planMonitoringGate(next, 'gluesync-core-hub');
    assert.ok(
      again.services.every(
        x => x.action === 'none' && x.reason === WIRING_IN_PLACE,
      ),
    );
  });

  it('keeps the map form of labels and environment', () => {
    const compose = preGateKit({
      grafana: {
        labels: { 'traefik.http.routers.dash.rule': 'PathPrefix(`/grafana`)' },
        environment: { GF_SECURITY_ADMIN_USER: 'admin' },
      },
    });
    const next = applyMonitoringGate(
      compose,
      planMonitoringGate(compose, 'gluesync-core-hub'),
    );
    assert.equal(
      next.services?.grafana?.labels?.[
        'traefik.http.routers.dash.middlewares' as never
      ],
      'dash-auth',
    );
    assert.deepEqual(next.services?.grafana?.environment, {
      GF_SECURITY_ADMIN_USER: 'admin',
      GF_AUTH_ANONYMOUS_ENABLED: 'true',
      GF_AUTH_ANONYMOUS_ORG_ROLE: 'Viewer',
    });
  });

  it('leaves a router with a middleware of its own alone, and Grafana without anonymous access', () => {
    const compose = preGateKit({
      grafana: {
        labels: [
          'traefik.http.routers.grafana.rule=PathPrefix(`/grafana`)',
          'traefik.http.routers.grafana.middlewares=my-sso@file',
        ],
        environment: [],
      },
    });
    const plan = planMonitoringGate(compose, 'gluesync-core-hub');
    const { grafana } = byService(plan);
    assert.equal(grafana.action, 'skip');
    assert.match(
      grafana.action === 'skip' ? grafana.reason : '',
      /my-sso@file/,
    );
    assert.deepEqual(
      applyMonitoringGate(compose, plan).services?.grafana,
      compose.services.grafana,
    );
  });

  it('honours the opt-out label', () => {
    const compose = preGateKit({
      prometheus: {
        labels: [
          'traefik.http.routers.prometheus.rule=PathPrefix(`/prometheus`)',
          `${OPT_OUT_LABEL}=false`,
        ],
      },
    });
    assert.equal(
      byService(planMonitoringGate(compose, 'gluesync-core-hub')).prometheus
        .action,
      'skip',
    );
  });

  it('keeps a value set by hand and an anonymous setting the customer chose', () => {
    const compose = preGateKit({
      grafana: {
        labels: [
          'traefik.http.routers.grafana.rule=PathPrefix(`/grafana`)',
          'traefik.http.middlewares.grafana-auth.forwardauth.address=https://hub.internal:1717/authentication/me',
        ],
        environment: ['GF_AUTH_ANONYMOUS_ENABLED=false'],
      },
    });
    const plan = planMonitoringGate(compose, 'gluesync-core-hub');
    const { grafana } = byService(plan);
    assert.ok(grafana.action === 'add');
    assert.ok(!grafana.missingLabels.some(k => k.endsWith('.address')));
    assert.deepEqual(grafana.missingEnv, ['GF_AUTH_ANONYMOUS_ORG_ROLE']);
    const next = applyMonitoringGate(compose, plan);
    assert.ok(
      next.services?.grafana?.labels?.includes(
        'traefik.http.middlewares.grafana-auth.forwardauth.address=https://hub.internal:1717/authentication/me',
      ),
    );
  });

  it('gates every router of a service that serves the path', () => {
    const compose = preGateKit({
      grafana: {
        labels: [
          'traefik.http.routers.grafana.rule=PathPrefix(`/grafana`)',
          'traefik.http.routers.grafana-lan.rule=Host(`lan`) && PathPrefix(`/grafana`)',
        ],
        environment: [],
      },
    });
    const plan = planMonitoringGate(compose, 'gluesync-core-hub');
    const { grafana } = byService(plan);
    assert.deepEqual(grafana.routers, ['grafana', 'grafana-lan']);
    const next = applyMonitoringGate(compose, plan);
    ['grafana', 'grafana-lan'].forEach(router => {
      Object.entries(gateLabels(router, ADDRESS)).forEach(([key, value]) => {
        assert.ok(
          next.services?.grafana?.labels?.includes(`${key}=${value}`),
          `${router} lacks ${key}`,
        );
      });
    });
  });

  it('leaves the whole service alone when any of its routers has a middleware of its own', () => {
    const compose = preGateKit({
      grafana: {
        labels: [
          'traefik.http.routers.grafana.rule=PathPrefix(`/grafana`)',
          'traefik.http.routers.grafana-lan.rule=Host(`lan`) && PathPrefix(`/grafana`)',
          'traefik.http.routers.grafana-lan.middlewares=lan-sso@file',
        ],
        environment: [],
      },
    });
    const plan = planMonitoringGate(compose, 'gluesync-core-hub');
    const { grafana } = byService(plan);
    assert.equal(grafana.action, 'skip');
    assert.match(
      grafana.action === 'skip' ? grafana.reason : '',
      /grafana-lan.*lan-sso@file/,
    );
    assert.deepEqual(
      applyMonitoringGate(compose, plan).services?.grafana,
      compose.services.grafana,
    );
  });

  it('leaves Grafana and Prometheus alone when they can be reached around the gate', () => {
    const exposed = (extra: Readonly<Record<string, unknown>>) =>
      preGateKit({
        grafana: { ...preGateKit().services.grafana, ...extra },
        prometheus: {
          ...preGateKit().services.prometheus,
          ports: [{ target: 9090, published: 9090 }],
        },
      });

    const withPort = exposed({ ports: ['3000:3000'] });
    const plan = planMonitoringGate(withPort, 'gluesync-core-hub');
    const s = byService(plan);
    assert.equal(s.grafana.action, 'skip');
    assert.match(
      s.grafana.action === 'skip' ? s.grafana.reason : '',
      /3000:3000.*dashboards public/,
    );
    assert.equal(s.prometheus.action, 'skip');
    assert.match(
      s.prometheus.action === 'skip' ? s.prometheus.reason : '',
      /9090:9090/,
    );
    assert.deepEqual(applyMonitoringGate(withPort, plan), withPort);

    const hostNetwork = exposed({ network_mode: 'host' });
    const { grafana } = byService(
      planMonitoringGate(hostNetwork, 'gluesync-core-hub'),
    );
    assert.equal(grafana.action, 'skip');
    assert.match(
      grafana.action === 'skip' ? grafana.reason : '',
      /network_mode: host/,
    );
  });

  it('counts an anonymous setting in the env_file as set, and adds only the rest', () => {
    const compose = preGateKit();
    const plan = planMonitoringGate(compose, 'gluesync-core-hub', {
      grafana: { GF_AUTH_ANONYMOUS_ENABLED: 'false' },
    });
    const { grafana } = byService(plan);
    assert.ok(grafana.action === 'add');
    assert.deepEqual(grafana.missingEnv, ['GF_AUTH_ANONYMOUS_ORG_ROLE']);
    assert.ok(
      !(
        applyMonitoringGate(compose, plan).services?.grafana
          ?.environment as ReadonlyArray<string>
      ).some(entry => entry.startsWith('GF_AUTH_ANONYMOUS_ENABLED=')),
    );

    const both = byService(
      planMonitoringGate(compose, 'gluesync-core-hub', {
        grafana: GRAFANA_ANONYMOUS_ENV,
      }),
    ).grafana;
    assert.deepEqual(both.action === 'add' && both.missingEnv, []);
  });

  it('plans nothing for a compose file with no Grafana or Prometheus route', () => {
    const compose = {
      services: {
        'gluesync-core-hub': { image: 'molo17/gluesync-core-hub:2.3.2.4' },
      },
    };
    assert.deepEqual(
      planMonitoringGate(compose, 'gluesync-core-hub').services,
      [],
    );
  });
});
