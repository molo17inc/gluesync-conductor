/* eslint-disable functional/immutable-data -- recorders for the test */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  HealChronosScrapeDeps,
  healChronosScrapeWith,
  resolvePrometheusConfPath,
  restartComposeService,
} from './healChronosScrape';
import planChronosScrape, {
  checkPlannedScrape,
  chronosTarget,
} from './planChronosScrape';

const KIT_PROMETHEUS = `global:
  scrape_interval: 5s
scrape_configs:
  - job_name: prometheus
    metrics_path: "/prometheus/metrics"
    static_configs:
      - targets:
          - prometheus:9090
  - job_name: gluesync-core-hub
    # decomment in case you're using HTTPS
    scheme: https
    tls_config:
      insecure_skip_verify: true # use it in case you're adopting self-signed certs
    static_configs:
      - targets:
          - gluesync-core-hub:1717
`;

const HTTPS = {
  scheme: 'https',
  host: 'gluesync-chronos',
  port: 1717,
} as const;

describe('chronosTarget', () => {
  it('follows SSL_ENABLED and PORT, list or map environment', () => {
    assert.deepEqual(
      chronosTarget('gluesync-chronos', {
        environment: ['SSL_ENABLED=true', 'PORT=1818'],
      }),
      { scheme: 'https', host: 'gluesync-chronos', port: 1818 },
    );
    assert.deepEqual(
      chronosTarget('c', { environment: { SSL_ENABLED: 'False' } } as never),
      { scheme: 'http', host: 'c', port: 1717 },
    );
    assert.deepEqual(
      chronosTarget('c', {
        environment: { SSL_ENABLED: true, PORT: 1819, X: { y: 1 } },
      } as never),
      { scheme: 'https', host: 'c', port: 1819 },
    );
    assert.equal(
      planChronosScrape('scrape_configs:\n  - job_name: a   \n', HTTPS).action,
      'add',
    );
    assert.deepEqual(chronosTarget('c', {}), {
      scheme: 'http',
      host: 'c',
      port: 1717,
    });
    assert.deepEqual(
      chronosTarget('c', {
        environment: ['SSL_ENABLED', 'PORT=abc', 7],
      } as never),
      { scheme: 'http', host: 'c', port: 1717 },
    );
    assert.deepEqual(
      chronosTarget('c', { environment: { SSL_ENABLED: null } } as never)
        .scheme,
      'http',
    );
  });
});

describe('planChronosScrape', () => {
  it('appends the job after the last one and keeps every other byte', () => {
    const plan = planChronosScrape(KIT_PROMETHEUS, HTTPS);

    assert.equal(plan.action, 'add');
    assert.ok(
      plan.action === 'add' && plan.text.startsWith(KIT_PROMETHEUS.trimEnd()),
    );
    assert.ok(
      plan.action === 'add' &&
        plan.text.endsWith(
          [
            '  - job_name: gluesync-chronos',
            '    # Chronos (scheduler) /metrics, added by Gluesync Conductor',
            '    scheme: https',
            '    tls_config:',
            '      insecure_skip_verify: true',
            '    static_configs:',
            '      - targets:',
            '          - gluesync-chronos:1717',
            '',
          ].join('\n'),
        ),
    );
    // Applying the plan twice changes nothing
    assert.equal(
      plan.action === 'add' && planChronosScrape(plan.text, HTTPS).action,
      'none',
    );
  });

  it('keeps what follows scrape_configs and the CRLF line endings', () => {
    const crlf = `scrape_configs:\r\n- job_name: a\r\n  static_configs:\r\n  - targets: [a:1]\r\nrule_files:\r\n- x.yml\r\n`;
    const plan = planChronosScrape(crlf, {
      scheme: 'http',
      host: 'gluesync-chronos',
      port: 1717,
    });

    assert.equal(plan.action, 'add');
    const text = plan.action === 'add' ? plan.text : '';
    assert.ok(text.includes('- job_name: gluesync-chronos\r\n  # Chronos'));
    assert.ok(!text.includes('tls_config'));
    assert.ok(text.endsWith('rule_files:\r\n- x.yml\r\n'));
    assert.ok(!/[^\r]\n/.test(text));
  });

  it('keeps the blank line between the last job and what follows', () => {
    const http = {
      scheme: 'http',
      host: 'gluesync-chronos',
      port: 1717,
    } as const;
    const job = [
      '  - job_name: gluesync-chronos',
      '    # Chronos (scheduler) /metrics, added by Gluesync Conductor',
      '    scheme: http',
      '    static_configs:',
      '      - targets:',
      '          - gluesync-chronos:1717',
    ].join('\n');
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        'scrape_configs:\n  - job_name: a\n    x: 1\n\nrule_files:\n  - x\n',
        `scrape_configs:\n  - job_name: a\n    x: 1\n${job}\n\nrule_files:\n  - x\n`,
      ],
      [
        'scrape_configs:\n  - job_name: a # c\n\n\n# trailing\n',
        `scrape_configs:\n  - job_name: a # c\n${job}\n\n\n# trailing\n`,
      ],
      // No line break at the end of the file
      [
        'scrape_configs:\n  - job_name: a',
        `scrape_configs:\n  - job_name: a\n${job}\n`,
      ],
      // A scalar last item
      [
        'scrape_configs:\n  - a\n\nb: 1\n',
        `scrape_configs:\n  - a\n${job}\n\nb: 1\n`,
      ],
    ];

    cases.forEach(([input, expected]) => {
      const plan = planChronosScrape(input, http);
      assert.equal(plan.action === 'add' && plan.text, expected);
      assert.equal(
        plan.action === 'add' && checkPlannedScrape(input, plan.text),
        undefined,
      );
    });
  });

  it('leaves the file alone when Chronos is already scraped or the file is unexpected', () => {
    const named = `${KIT_PROMETHEUS}  - job_name: gluesync-chronos\n`;
    const byTarget = `${
      KIT_PROMETHEUS
    }  - job_name: scheduler\n    static_configs:\n      - targets: ["gluesync-chronos:9999"]\n`;
    assert.deepEqual(planChronosScrape(named, HTTPS), {
      action: 'none',
      reason: 'Chronos is already scraped',
    });
    assert.equal(planChronosScrape(byTarget, HTTPS).action, 'none');
    assert.match(
      String((planChronosScrape('a: [', HTTPS) as { reason: string }).reason),
      /not valid YAML/,
    );
    assert.equal(
      (planChronosScrape('global: {}\n', HTTPS) as { reason: string }).reason,
      'prometheus.yml has no scrape_configs list',
    );
    assert.equal(
      (
        planChronosScrape('scrape_configs: [{job_name: a}]\n', HTTPS) as {
          reason: string;
        }
      ).reason,
      'scrape_configs is a flow-style list',
    );
    assert.equal(
      (planChronosScrape('scrape_configs:\n', HTTPS) as { reason: string })
        .reason,
      'prometheus.yml has no scrape_configs list',
    );
  });
});

describe('checkPlannedScrape', () => {
  const planned = (text: string): string => {
    const plan = planChronosScrape(text, HTTPS);
    return plan.action === 'add' ? plan.text : '';
  };

  it('accepts the previous file plus the gluesync-chronos job', () => {
    assert.equal(
      checkPlannedScrape(KIT_PROMETHEUS, planned(KIT_PROMETHEUS)),
      undefined,
    );
  });

  it('refuses a file that does not parse or is not the previous one plus the job', () => {
    const good = planned(KIT_PROMETHEUS);

    assert.match(
      String(checkPlannedScrape(KIT_PROMETHEUS, `${good}  bad: [\n`)),
      /^is not valid YAML/,
    );
    assert.match(
      String(checkPlannedScrape('a: [', good)),
      /^replaces a file that is not valid YAML/,
    );
    assert.equal(
      checkPlannedScrape(KIT_PROMETHEUS, 'global: {}\n'),
      'has no scrape_configs list',
    );
    // A previous job lost
    assert.equal(
      checkPlannedScrape(
        KIT_PROMETHEUS,
        good.replace('job_name: prometheus', 'job_name: other'),
      ),
      'does not keep the previous scrape jobs and add gluesync-chronos after them',
    );
    // Another job name appended
    assert.equal(
      checkPlannedScrape(
        KIT_PROMETHEUS,
        good.replace('job_name: gluesync-chronos', 'job_name: x'),
      ),
      'does not keep the previous scrape jobs and add gluesync-chronos after them',
    );
    assert.equal(
      checkPlannedScrape(
        KIT_PROMETHEUS,
        good.replace('scrape_interval: 5s', 'scrape_interval: 9s'),
      ),
      'changes more than scrape_configs',
    );
  });
});

const deps = (over: Partial<HealChronosScrapeDeps> = {}) => {
  const writes: Array<[string, string]> = [];
  const restarts: Array<[string, string]> = [];
  const sleeps: number[] = [];
  const order: string[] = [];
  const base: HealChronosScrapeDeps = {
    readCompose: async () => ({
      services: {
        'gluesync-chronos': {
          image: 'molo17/gluesync-chronos:0.3.6',
          environment: ['SSL_ENABLED=true'],
        },
        prometheus: {
          image: 'molo17/prometheus:3.16.0',
          volumes: [
            './prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro',
          ],
        },
      },
    }),
    exists: path => path.endsWith('prometheus/prometheus.yml'),
    read: async () => KIT_PROMETHEUS,
    write: async (path, text) => {
      order.push('write');
      writes.push([path, text]);
    },
    plan: planChronosScrape,
    servesMetrics: async () => {
      order.push('probe');
      return true;
    },
    composeProject: async () => 'kit',
    restartService: async (name, project) => {
      order.push('restart');
      restarts.push([name, project]);
      return 1;
    },
    exclusive: async perform => {
      order.push('lock');
      const outcome = await perform();
      order.push('unlock');
      return outcome;
    },
    sleep: async ms => {
      sleeps.push(ms);
    },
  };
  return { deps: { ...base, ...over }, writes, restarts, sleeps, order };
};

const RETRY = { attempts: 6, delayMs: 5000 } as const;

describe('healChronosScrapeWith', () => {
  it('adds the job and restarts the Prometheus of its own project, under the lock', async () => {
    const { deps: d, writes, restarts, order } = deps();
    const outcome = await healChronosScrapeWith(d, RETRY);

    assert.equal(outcome.action, 'add');
    assert.equal(outcome.prometheus, 'prometheus');
    assert.equal(writes.length, 1);
    assert.match(
      writes[0][0],
      /root-folder[\\/]prometheus[\\/]prometheus\.yml$/,
    );
    assert.ok(writes[0][1].includes('gluesync-chronos:1717'));
    assert.deepEqual(restarts, [['prometheus', 'kit']]);
    // Probed outside the lock; the write and the restart under it
    assert.deepEqual(order, ['probe', 'lock', 'write', 'restart', 'unlock']);
  });

  it('tries Chronos again a few times before it gives up', async () => {
    const answers = [false, false, true];
    const late = deps({ servesMetrics: async () => answers.shift() ?? false });
    assert.equal((await healChronosScrapeWith(late.deps, RETRY)).action, 'add');
    assert.deepEqual(late.sleeps, [5000, 5000]);
    assert.equal(late.writes.length, 1);

    const never = deps({ servesMetrics: async () => false });
    const outcome = await healChronosScrapeWith(never.deps, RETRY);
    assert.equal(outcome.action, 'no-metrics');
    assert.match(outcome.reason, /does not serve \/metrics/);
    assert.equal(never.sleeps.length, 5);
    assert.equal(never.writes.length, 0);

    const once = deps({ servesMetrics: async () => false });
    assert.equal(
      (await healChronosScrapeWith(once.deps, { attempts: 1, delayMs: 5000 }))
        .action,
      'no-metrics',
    );
    assert.equal(once.sleeps.length, 0);
  });

  it('plans again under the lock and writes nothing when the job came meanwhile', async () => {
    const reads = [
      KIT_PROMETHEUS,
      `${KIT_PROMETHEUS}  - job_name: gluesync-chronos\n`,
    ];
    const {
      deps: d,
      writes,
      restarts,
    } = deps({
      read: async () => reads.shift() ?? '',
    });
    const outcome = await healChronosScrapeWith(d, RETRY);

    assert.equal(outcome.action, 'none');
    assert.equal(outcome.reason, 'Chronos is already scraped');
    assert.equal(writes.length, 0);
    assert.equal(restarts.length, 0);
  });

  it('writes nothing when the planned file does not check out', async () => {
    const {
      deps: d,
      writes,
      restarts,
    } = deps({
      plan: (text, target) => {
        const plan = planChronosScrape(text, target);
        return plan.action === 'add'
          ? { ...plan, text: `${plan.text}  oops: [\n` }
          : plan;
      },
    });
    const outcome = await healChronosScrapeWith(d, RETRY);

    assert.equal(outcome.action, 'none');
    assert.match(
      outcome.reason,
      /^the planned prometheus\.yml is not valid YAML/,
    );
    assert.equal(writes.length, 0);
    assert.equal(restarts.length, 0);
  });

  it('touches nothing when its own compose project is unknown', async () => {
    const {
      deps: d,
      writes,
      restarts,
    } = deps({
      composeProject: async () => undefined,
    });
    const outcome = await healChronosScrapeWith(d, RETRY);

    assert.equal(outcome.action, 'none');
    assert.match(outcome.reason, /own compose project is unknown/);
    assert.equal(writes.length, 0);
    assert.equal(restarts.length, 0);
  });

  it('does nothing without Chronos, Prometheus or a reachable configuration', async () => {
    const noChronos = deps({
      readCompose: async () => ({
        services: { prometheus: { image: 'prom/prometheus' } },
      }),
    });
    assert.equal(
      (await healChronosScrapeWith(noChronos.deps, RETRY)).reason,
      'no Chronos service in the stack',
    );

    const noProm = deps({
      readCompose: async () => ({
        services: { scheduler: { image: 'molo17/gluesync-chronos:1' } },
      }),
    });
    assert.equal(
      (await healChronosScrapeWith(noProm.deps, RETRY)).reason,
      'no Prometheus service in the stack',
    );

    const noFile = deps({ exists: () => false });
    assert.equal(
      (await healChronosScrapeWith(noFile.deps, RETRY)).reason,
      'the Prometheus configuration file is not reachable',
    );

    const already = deps({
      read: async () => `${KIT_PROMETHEUS}  - job_name: gluesync-chronos\n`,
    });
    assert.equal(
      (await healChronosScrapeWith(already.deps, RETRY)).action,
      'none',
    );
    assert.equal(already.writes.length, 0);
  });
});

describe('resolvePrometheusConfPath', () => {
  it('maps file and folder mounts to the Conductor root folder, then falls back to the kit path', () => {
    const all = () => true;
    assert.match(
      String(
        resolvePrometheusConfPath(
          {
            volumes: [
              './prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro',
            ],
          },
          all,
        ),
      ),
      /root-folder[\\/]prometheus[\\/]prometheus\.yml$/,
    );
    assert.equal(
      resolvePrometheusConfPath(
        { volumes: ['/srv/prom:/etc/prometheus'] },
        all,
      ),
      '/srv/prom/prometheus.yml',
    );
    assert.match(
      String(
        resolvePrometheusConfPath({ volumes: ['data:/prometheus'] }, p =>
          p.includes('root-folder'),
        ),
      ),
      /root-folder[\\/]prometheus[\\/]prometheus\.yml$/,
    );
    assert.equal(
      resolvePrometheusConfPath(undefined, () => false),
      null,
    );
  });
});

describe('restartComposeService', () => {
  it('restarts only the containers of the service in the given compose project', async () => {
    const filters: unknown[] = [];
    const restarted: string[] = [];
    const docker = {
      listContainers: async (options: unknown) => {
        filters.push(options);
        return [{ Id: 'p1' }];
      },
      getContainer: (id: string) => ({
        restart: async () => {
          restarted.push(id);
        },
      }),
    };

    assert.equal(
      await restartComposeService(docker as never, 'prometheus', 'kit'),
      1,
    );
    assert.deepEqual(filters, [
      {
        filters: {
          label: [
            'com.docker.compose.service=prometheus',
            'com.docker.compose.project=kit',
          ],
        },
      },
    ]);
    assert.deepEqual(restarted, ['p1']);
  });
});
