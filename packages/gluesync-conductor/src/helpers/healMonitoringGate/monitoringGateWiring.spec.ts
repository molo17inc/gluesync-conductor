import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  GRAFANA_ANONYMOUS_ENV,
  OPT_OUT_LABEL,
  WIRING_IN_PLACE,
  applyMonitoringGate,
  coreHubAuthAddress,
  gateLabels,
  planMonitoringGate,
  routerFor,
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

describe('routerFor', () => {
  it('finds the router whose rule serves the path, in any quoting', () => {
    assert.equal(
      routerFor(
        { 'traefik.http.routers.g.rule': 'PathPrefix(`/grafana`)' },
        '/grafana',
      ),
      'g',
    );
    assert.equal(
      routerFor(
        { 'traefik.http.routers.g.rule': 'PathPrefix("/grafana/")' },
        '/grafana',
      ),
      'g',
    );
    assert.equal(
      routerFor(
        {
          'traefik.http.routers.g.rule': 'Host(`x`) && PathPrefix(`/grafana`)',
        },
        '/grafana',
      ),
      'g',
    );
  });

  it('does not take another path that starts the same way', () => {
    assert.equal(
      routerFor(
        { 'traefik.http.routers.g.rule': 'PathPrefix(`/grafana2`)' },
        '/grafana',
      ),
      undefined,
    );
    assert.equal(
      routerFor(
        { 'traefik.http.routers.c.rule': 'PathPrefix(`/`)' },
        '/grafana',
      ),
      undefined,
    );
  });
});

describe('coreHubAuthAddress', () => {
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
