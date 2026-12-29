import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';
import { AxiosError } from 'axios';

import { ComposeFileCorruptError } from '../../../helpers/composeFile/ensureValidCompose/composeFile.errors';
import { DiskFullError } from '../../../helpers/file/safeWriteFile/safeWriteFile.errors';
import loadWithStubs from '../../../testing/loadWithStubs';
import fakeImageStore from '../../../testing/fakeImageStore';
import type { PruneDocker } from '../../../helpers/pruneStackImages/pruneStackImages.model';
import { UpdateRefusedByPipelinesError } from '../../../helpers/pipelineMaintenance/pipelineMaintenance.errors';
import { drainTimeoutForRequest } from '../../../helpers/pipelineMaintenance/pipelineMaintenance';
import type { DoContainersActionHandler } from './doContainersAction.model';
import {
  describeControlOperation,
  isControlOperation,
} from '../../../helpers/controlOperation/controlOperation';

const root = path.resolve(__dirname, '../../..');
const helper = (p: string): string => path.join(root, 'helpers', p);
const here = (p: string): string => path.resolve(__dirname, p);

type Info = {
  needsUpdate: boolean;
  id: string;
  availableVersion: string;
  refusal?: string;
};
type Call = readonly unknown[];

type Options = {
  env?: Record<string, string>;
  updateMode?: boolean;
  actions?: Record<string, (id: string) => Promise<unknown>>;
  compose?: unknown;
  composeError?: unknown;
  modules?: Record<string, Info | null | Error>;
  needsMigration?: boolean;
  migrationError?: unknown;
  grafana?: { applied: boolean; serviceId?: string };
  conductorOnly?: { id: string; results: PromiseSettledResult<unknown>[] };
  bulk?: {
    orderedIds: string[];
    results: PromiseSettledResult<unknown>[];
    pipelines?: unknown;
  };
  // updateNormalBulk throws (a refused pipeline drain)
  bulkError?: unknown;
  // UPDATE_PIPELINE_MAINTENANCE
  pipelineMaintenance?: boolean;
  // The disaster-recovery role this host's Core Hub reports on its control port
  drRole?: string;
  // The reason the standby decision gives when it refuses
  drReason?: string;
  // The update asked for this Conductor to restart after the reply
  conductorRestart?: boolean;
  rebootError?: unknown;
  restartError?: unknown;
  // The full restart helper runs until this settles
  restartRuns?: Promise<void>;
  // What pinRunningImages finds, or how it fails
  pins?: ReadonlyArray<unknown> | Error;
  // reconcileRunningImages: fails, or moves the compose file the update reads
  reconcileError?: unknown;
  reconciled?: unknown;
  availableBytes?: number;
  // Compose unless told otherwise; `null` is "Docker not answering"
  orchestrator?: unknown;
  // What the Gluesync Control marker in the install folder says is running
  controlOperation?: { action: string; ids: string[]; since: string };
  // What the Chronos scrape heal returns, one per call
  chronosScrape?: Array<{
    action: string;
    reason: string;
    prometheus?: string;
  }>;
};

type ChronosScrapeCall = {
  attempts?: number;
  exclusive: (perform: () => Promise<unknown>) => Promise<unknown>;
};

const ENV_KEYS = [
  'IS_WINDOWS',
  'HELPER_IMAGE_BASE',
  'CORE_HUB_NAME',
  'UPDATE_IMAGE_PRUNE',
];
const saved = new Map(ENV_KEYS.map(k => [k, process.env[k]]));

afterEach(() => {
  ENV_KEYS.forEach(k => {
    const value = saved.get(k);
    if (value === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = value;
    }
  });
});

const pending = (): Promise<void> =>
  new Promise<void>(resolve => {
    setImmediate(resolve);
  });

const ok = (id: string): Info => ({
  needsUpdate: false,
  id,
  availableVersion: '2.2.5',
});

const load = (options: Options = {}) => {
  ENV_KEYS.forEach(k => delete process.env[k]);
  Object.assign(process.env, options.env);

  const calls = {
    createActions: [] as Call[],
    checked: [] as string[],
    bulk: [] as Call[],
    conductorOnly: [] as Call[],
    migration: [] as Call[],
    reboot: [] as Call[],
    restartLinux: [] as Call[],
    restartWindows: [] as Call[],
    updateMode: 0,
    freeSpace: [] as Call[],
    logs: [] as string[],
    grafana: [] as Call[],
    swarmForceUpdates: [] as string[],
    swarmStackRestarts: [] as Call[],
    pinned: 0,
    order: [] as string[],
    // How the Gluesync Control marker was read: 'sync' or 'async'
    markerReads: [] as string[],
    proxyHeals: [] as unknown[],
    chronosScrape: [] as ChronosScrapeCall[],
    maintenanceOptions: [] as unknown[],
  };
  const log =
    (level: string) =>
    (...args: unknown[]) => {
      calls.logs.push(
        `${level}: ${args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`,
      );
    };
  const logger = {
    debug: log('debug'),
    info: log('info'),
    warn: log('warn'),
    error: log('error'),
  };

  const actions = options.actions ?? {};
  const subject = loadWithStubs<{
    default: DoContainersActionHandler;
    enterContainerAction: (
      key: { action: string; ids: readonly string[] },
      perform: () => Promise<{ statusCode: number; body: unknown }>,
    ) => { kind: string; outcome: Promise<unknown> };
    runAsContainerActionWhenFree: (
      action: string,
      perform: () => Promise<unknown>,
    ) => Promise<unknown>;
    isContainerActionRunning: () => Promise<boolean>;
  }>(here('./doContainersAction'), {
    [helper('dockerode/createActions/createActions')]: {
      default: (...args: unknown[]) => {
        calls.createActions.push(args);
        return {
          ...actions,
          update: actions.update ?? (async () => 'updated'),
          restart: actions.restart ?? (async () => 'restarted'),
        };
      },
    },
    [helper('healChronosScrape/healChronosScrape')]: {
      CHRONOS_PROBE_ATTEMPTS: 6,
      CHRONOS_PROBE_DELAY_MS: 5000,
      default: async (
        exclusive: ChronosScrapeCall['exclusive'],
        attempts?: number,
      ) => {
        calls.chronosScrape.push({ exclusive, attempts });
        return (
          options.chronosScrape?.shift() ?? {
            action: 'none',
            reason: 'stubbed',
          }
        );
      },
    },
    [helper('healProxyErrorPages/healProxyErrorPages')]: {
      default: async (heal: unknown) => {
        calls.proxyHeals.push(heal);
        return { action: 'none', reason: 'stubbed' };
      },
    },
    [helper('composeFile/readComposeFile/readComposeFile')]: {
      readComposeFile: async () => {
        calls.order.push('read compose');
        if (options.composeError) {
          throw options.composeError;
        }
        // What the reconcile wrote, once it has run
        return calls.order.includes('reconcile') && options.reconciled
          ? options.reconciled
          : (options.compose ?? { services: {} });
      },
    },
    [helper('checkModuleUpdate/checkModuleUpdate')]: {
      default: async (_d: unknown, _c: unknown, _r: unknown, name: string) => {
        calls.checked.push(name);
        const info =
          options.modules && name in options.modules
            ? options.modules[name]
            : ok(name);
        if (info instanceof Error) {
          throw info;
        }
        return info;
      },
    },
    [here('./handleUpdate/updateConductorOnly')]: {
      default: async (...args: unknown[]) => {
        calls.conductorOnly.push(args);
        return (
          options.conductorOnly ?? {
            id: 'gluesync-conductor',
            results: [{ status: 'fulfilled', value: 'conductor updated' }],
          }
        );
      },
    },
    [here('./handleUpdate/updateNormalBulk')]: {
      default: async (...args: unknown[]) => {
        calls.bulk.push(args);
        if (options.bulkError) {
          throw options.bulkError;
        }
        return (
          options.bulk ?? {
            orderedIds: ['a'],
            results: [{ status: 'fulfilled', value: 'a updated' }],
          }
        );
      },
    },
    [here('./migrationWithUpdate/migrationWithUpdate')]: {
      default: async (...args: unknown[]) => {
        calls.migration.push(args);
        if (options.migrationError) {
          throw options.migrationError;
        }
      },
    },
    [path.join(root, 'plugins/apiBlockerAsUpdating')]: {
      enableUpdateMode: () => {
        calls.updateMode += 1;
      },
      isUpdateMode: () => options.updateMode ?? false,
    },
    [helper('conductorRestartAfterUpdate/conductorRestartAfterUpdate')]: {
      conductorRestartRequested: () => options.conductorRestart ?? false,
      takeConductorRestart: () => options.conductorRestart ?? false,
    },
    [helper('autoReboot/autoReboot')]: {
      autoReboot: async (...args: unknown[]) => {
        calls.reboot.push(args);
        if (options.rebootError) {
          throw options.rebootError;
        }
      },
    },
    [helper('getRootPath/getRootPath')]: { default: () => '/host/project' },
    [helper('composeFile/composeBackup/composeBackup')]: {
      composeFilePath: () => '/host/project/docker-compose.yml',
    },
    [helper('file/ensureFreeSpace/ensureFreeSpace')]: {
      getUpdateMinFreeBytes: () => 1000,
      default: async (paths: readonly string[], needed: number) => {
        calls.freeSpace.push([paths, needed]);
        const available = options.availableBytes ?? 1e12;
        if (available < needed) {
          throw new DiskFullError(paths[0], needed, available);
        }
      },
    },
    [helper('restartAllServices/windowsRestart')]: {
      default: async (...args: unknown[]) => {
        calls.restartWindows.push(args);
        if (options.restartError) {
          throw options.restartError;
        }
      },
    },
    [helper('restartAllServices/linuxRestart')]: {
      default: async (...args: unknown[]) => {
        calls.restartLinux.push(args);
        await options.restartRuns;
        if (options.restartError) {
          throw options.restartError;
        }
      },
    },
    // Fresh per load: whether a full restart runs is module state
    [helper('restartAllServices/fullRestartInProgress')]: loadWithStubs(
      helper('restartAllServices/fullRestartInProgress'),
      {},
    ),
    [helper('composeFile/reconcileRunningImages/reconcileRunningImages')]: {
      default: async () => {
        calls.order.push('reconcile');
        if (options.reconcileError) {
          throw options.reconcileError;
        }
        return [];
      },
    },
    [helper('pinRunningImages/pinRunningImages')]: {
      default: async () => {
        calls.pinned += 1;
        if (options.pins instanceof Error) {
          throw options.pins;
        }
        return options.pins ?? [];
      },
    },
    [helper('migrationNeeded/migrationNeeded')]: {
      migrationNeeded: async () => options.needsMigration ?? false,
    },
    [helper('handleGrafanaEmbeddedDashboard/handleGrafanaEmbeddedDashboard')]: {
      default: async (...args: unknown[]) => {
        calls.grafana.push(args);
        return options.grafana ?? { applied: false };
      },
    },
    [helper('orchestrator/getOrchestrator/getOrchestrator')]: {
      getDecidedOrchestrator: async () =>
        'orchestrator' in options
          ? (options.orchestrator ?? undefined)
          : { mode: 'compose' },
    },
    [helper('swarm/forceUpdateService/forceUpdateService')]: {
      default: async (_docker: unknown, name: string) => {
        calls.swarmForceUpdates.push(name);
      },
    },
    [helper('swarm/restartSwarmStack/restartSwarmStack')]: {
      default: async (...args: unknown[]) => {
        calls.swarmStackRestarts.push(args);
        await options.restartRuns;
        if (options.restartError) {
          throw options.restartError;
        }
        return [];
      },
    },
    [helper('pipelineMaintenance/pipelineMaintenance')]: {
      default: (maintenanceOptions: unknown) => {
        calls.maintenanceOptions.push(maintenanceOptions);
        return 'pipeline maintenance';
      },
      drainsPipelinesFor: (standbyUpdate: boolean) =>
        !standbyUpdate && (options.pipelineMaintenance ?? true),
      // The real one: the request's drainTimeoutSeconds reaches it
      drainTimeoutForRequest,
    },
    [helper('disasterRecoveryStandby/disasterRecoveryStandby')]: {
      // As the real one: a pair run ID and a Core Hub that reports STANDBY
      default: async (pairRunId?: string) =>
        (pairRunId?.trim() ?? '') !== '' && options.drRole === 'STANDBY'
          ? { allowed: true }
          : { allowed: false, reason: options.drReason },
    },
    [helper('controlOperation/controlOperation')]: {
      readControlOperation: () => {
        calls.markerReads.push('sync');
        return options.controlOperation;
      },
      readControlOperationAsync: async () => {
        calls.markerReads.push('async');
        return options.controlOperation;
      },
      describeControlOperation,
      isControlOperation,
    },
    [path.join(root, 'utils/logger')]: { getLogger: () => logger },
  });

  return {
    handler: subject.default,
    calls,
    enter: subject.enterContainerAction,
    whenFree: subject.runAsContainerActionWhenFree,
    isRunning: subject.isContainerActionRunning,
  };
};

type Reply = {
  statusCode?: number;
  headers: Record<string, string>;
  sent: unknown[];
  code: (n: number) => Reply;
  header: (k: string, v: string) => Reply;
  send: (body: unknown) => Reply;
};

const fakeReply = (): Reply => {
  const reply: Reply = {
    headers: {},
    sent: [],
    code: n => {
      reply.statusCode = n;
      return reply;
    },
    header: (k, v) => {
      reply.headers[k] = v;
      return reply;
    },
    send: body => {
      reply.sent.push(body);
      return reply;
    },
  };
  return reply;
};

type Docker = {
  ping?: () => Promise<unknown>;
  pruneImages?: (opts: unknown) => Promise<unknown>;
  listContainers?: (opts: unknown) => Promise<unknown>;
  listImages?: (opts: unknown) => Promise<unknown>;
  getImage?: (reference: string) => { remove: () => Promise<unknown> };
};

const run = async (
  loaded: ReturnType<typeof load>,
  body: Record<string, unknown>,
  docker: Docker | PruneDocker = {},
) => {
  const reply = fakeReply();
  const req = {
    body,
    server: {
      docker: {
        ping: async () => 'OK',
        pruneImages: async () => ({ ImagesDeleted: [], SpaceReclaimed: 0 }),
        listContainers: async () => [],
        listImages: async () => [],
        getImage: () => ({ remove: async () => [] }),
        ...docker,
      },
    },
    log: {
      debug: (...a: unknown[]) => loaded.calls.logs.push(`debug: ${a[0]}`),
      info: (...a: unknown[]) => loaded.calls.logs.push(`info: ${a.length}`),
      warn: (...a: unknown[]) => loaded.calls.logs.push(`warn: ${a.at(-1)}`),
      error: (...a: unknown[]) => loaded.calls.logs.push(`error: ${a.at(-1)}`),
    },
  };
  const invoke = loaded.handler as unknown as (
    request: unknown,
    response: unknown,
  ) => Promise<void>;
  await invoke(req, reply);
  return reply;
};

const body = (reply: Reply): any => reply.sent[0];

describe('doContainersAction generic actions', () => {
  it('reports one item per id, with the failure text of rejected ones', async () => {
    const loaded = load({
      actions: {
        stop: async (id: string) => {
          if (id === 'bad') {
            throw new Error('cannot stop');
          }
          return `${id} stopped`;
        },
      },
    });
    const reply = await run(loaded, { action: 'stop', ids: ['good', 'bad'] });
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(body(reply), {
      success: true,
      data: {
        containers: [
          { id: 'good', status: 'OK', message: 'good stopped' },
          { id: 'bad', status: 'ERROR', message: 'cannot stop' },
        ],
      },
    });
  });

  it('treats a missing ids list as empty', async () => {
    const reply = await run(load({ actions: { stop: async () => 'x' } }), {
      action: 'stop',
    });
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(body(reply).data.containers, []);
  });

  it('refuses everything but restart while the conductor is updating', async () => {
    const reply = await run(
      load({ updateMode: true, actions: { stop: async () => 'x' } }),
      { action: 'stop', ids: ['a'] },
    );
    assert.equal(reply.statusCode, 503);
    const { diagnosis, ...rest } = body(reply);
    assert.deepEqual(rest, {
      success: false,
      error: 'Conductor is updating',
      details: 'Only restart operations are allowed during update mode',
    });
    // The UI reads the diagnosis to wait instead of retrying.
    assert.equal(diagnosis.code, 'CONDUCTOR_UPDATING');
    assert.equal(diagnosis.owner, 'local');
    assert.deepEqual(diagnosis.resolutionCodes, ['WAIT_FOR_CONDUCTOR_UPDATE']);
  });

  it('answers 500 for an unknown action and checks that docker is up', async () => {
    const loaded = load();
    let pinged = 0;
    const reply = await run(
      loaded,
      { action: 'explode', ids: [] },
      {
        ping: async () => {
          pinged += 1;
        },
      },
    );
    assert.equal(pinged, 1);
    assert.equal(reply.statusCode, 500);
    assert.deepEqual(body(reply), {
      success: false,
      error: 'Failed to do containers action',
      details: 'Unknown action: explode',
    });
    assert.ok(
      loaded.calls.logs.includes('debug: Docker daemon is responding to ping'),
    );
  });

  it('logs when docker does not answer the ping after a failure', async () => {
    const loaded = load();
    const reply = await run(
      loaded,
      { action: 'explode', ids: [] },
      {
        ping: async () => {
          throw new Error('socket closed');
        },
      },
    );
    assert.equal(reply.statusCode, 500);
    assert.ok(
      loaded.calls.logs.includes(
        'error: Docker daemon ping failed: socket closed',
      ),
    );
  });

  it('logs a non-Error failure as JSON and answers with its text', async () => {
    const loaded = load({ composeError: 'disk gone' });
    const reply = await run(loaded, { action: 'update', ids: [] });
    assert.equal(reply.statusCode, 500);
    assert.equal(body(reply).details, 'disk gone');
    assert.ok(
      loaded.calls.logs.includes(
        'error: Error do containers action: "disk gone"',
      ),
    );
  });
});

describe('doContainersAction failure details', () => {
  const axiosFailure = (status: number | undefined, data?: unknown) =>
    new AxiosError(
      'request failed',
      'ERR_BAD_RESPONSE',
      undefined,
      undefined,
      status === undefined
        ? undefined
        : ({ status, data, statusText: '', headers: {}, config: {} } as never),
    );

  const cases: ReadonlyArray<
    readonly [string, number | undefined, unknown, number, string]
  > = [
    ['a string body', 502, 'bad gateway', 502, 'bad gateway'],
    [
      'a message field',
      404,
      { message: 'no such thing' },
      404,
      'no such thing',
    ],
    ['an error field', 400, { error: 'bad input' }, 400, 'bad input'],
    ['an unknown object', 500, { code: 7 }, 500, '{"code":7}'],
    ['no response at all', undefined, undefined, 500, 'request failed'],
  ];

  cases.forEach(([name, status, data, expectedStatus, expectedDetails]) => {
    it(`uses the upstream status and ${name} for an axios error`, async () => {
      const failure = axiosFailure(status, data);
      const loaded = load({ composeError: failure });
      const reply = await run(loaded, { action: 'update', ids: [] });
      assert.equal(reply.statusCode, expectedStatus);
      assert.deepEqual(body(reply), {
        success: false,
        error: 'Failed to do containers action',
        details: expectedDetails,
      });
    });
  });
});

describe('doContainersAction action gate', () => {
  it('refuses every action while Gluesync Control updates the stack, and does nothing', async () => {
    const calls = new Map([['stop', 0]]);
    const loaded = load({
      controlOperation: {
        action: 'gluesync-control-update',
        ids: [],
        since: '2026-12-21T10:00:00.000Z',
      },
      actions: {
        stop: async () => {
          calls.set('stop', (calls.get('stop') ?? 0) + 1);
          return 'stopped';
        },
      },
    });

    const refused = await run(loaded, { action: 'stop', ids: ['a'] });

    assert.equal(refused.statusCode, 409);
    assert.equal(refused.headers['Retry-After'], '30');
    assert.deepEqual(body(refused), {
      success: false,
      error: 'Another container action is in progress',
      details:
        'Gluesync Control is running an update on this server (started at 2026-12-21T10:00:00.000Z); try again when it has finished (if Gluesync Control no longer runs, remove .gluesync-control-operation.json from the install folder)',
    });
    assert.equal(calls.get('stop'), 0);
  });

  it('says that Gluesync Control holds the stack without reading its marker synchronously', async () => {
    const loaded = load({
      controlOperation: {
        action: 'gluesync-control-restore',
        ids: [],
        since: '2026-12-21T10:00:00.000Z',
      },
    });

    assert.equal(await loaded.isRunning(), true);
    assert.deepEqual(loaded.calls.markerReads, ['async']);
    assert.equal(await load().isRunning(), false);
  });

  const deferred = () => {
    const state = { release: () => {} };
    const promise = new Promise<string>(resolve => {
      state.release = () => resolve('done');
    });
    return { promise, state };
  };

  it('refuses a different action while one runs, with Retry-After', async () => {
    const { promise, state } = deferred();
    const loaded = load({
      actions: { stop: () => promise, start: async () => 'started' },
    });
    const first = run(loaded, { action: 'stop', ids: ['a'] });
    const refused = await run(loaded, { action: 'start', ids: ['a'] });

    assert.equal(refused.statusCode, 409);
    assert.equal(refused.headers['Retry-After'], '30');
    assert.equal(
      body(refused).error,
      'Another container action is in progress',
    );
    assert.match(
      body(refused).details,
      /^"stop" started at \d{4}-\d{2}-\d{2}T.*; try again when it has finished$/,
    );
    assert.ok(loaded.calls.logs.some(l => l.startsWith('warn:')));

    state.release();
    assert.equal((await first).statusCode, 200);

    const after = await run(loaded, { action: 'start', ids: ['a'] });
    assert.equal(after.statusCode, 200);
  });

  it('says that the startup checks are running when they hold the gate', async () => {
    const { promise, state } = deferred();
    const loaded = load();
    const startup = loaded.enter({ action: 'startup-heal', ids: [] }, () =>
      promise.then(() => ({ statusCode: 200, body: {} })),
    );
    const refused = await run(loaded, { action: 'update', ids: [] });

    assert.equal(startup.kind, 'started');
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.headers['Retry-After'], '30');
    assert.match(
      body(refused).details,
      /^Conductor is finishing its startup checks \(started at .*\); try again shortly$/,
    );

    state.release();
    await startup.outcome;
  });

  it('lets the same action on the same ids join the running one', async () => {
    const { promise, state } = deferred();
    const loaded = load({ actions: { stop: () => promise } });
    const first = run(loaded, { action: 'stop', ids: ['b', 'a'] });
    const joined = run(loaded, { action: 'stop', ids: ['a', 'b'] });
    state.release();
    const [one, two] = await Promise.all([first, joined]);

    assert.equal(one.statusCode, 200);
    assert.equal(two.statusCode, 200);
    assert.deepEqual(body(two), body(one));
    assert.ok(loaded.calls.logs.includes('info: 2'));
  });
});

describe('doContainersAction runAsContainerActionWhenFree', () => {
  it('runs the work under the container-action lock and returns its value', async () => {
    const loaded = load();
    const value = await loaded.whenFree('chronos-scrape', async () =>
      loaded.isRunning(),
    );

    assert.equal(value, true);
    assert.equal(await loaded.isRunning(), false);
  });

  it('waits for a running action before it runs the work', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const loaded = load();
      const order: string[] = [];
      const held = { release: () => {} };
      const running = loaded.enter(
        { action: 'update', ids: [] },
        () =>
          new Promise(resolve => {
            held.release = () => {
              order.push('update done');
              resolve({ statusCode: 200, body: {} });
            };
          }),
      );
      const waiting = loaded.whenFree('chronos-scrape', async () => {
        order.push('work');
        return 'done';
      });

      await new Promise(setImmediate);
      assert.deepEqual(order, []);
      held.release();
      await running.outcome;
      mock.timers.tick(1000);

      assert.equal(await waiting, 'done');
      assert.deepEqual(order, ['update done', 'work']);
    } finally {
      mock.timers.reset();
    }
  });

  it('rethrows what the work throws and lets the lock go', async () => {
    const loaded = load();

    await assert.rejects(
      loaded.whenFree('chronos-scrape', async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal(await loaded.isRunning(), false);
  });
});

describe('doContainersAction restart', () => {
  it('restarts the whole stack on Linux once the reply has gone out', async () => {
    const loaded = load();
    const reply = await run(loaded, { action: 'restart', ids: [] });
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(body(reply).data.containers, [
      { id: 'ALL', status: 'OK', message: 'Full stack restart initiated.' },
    ]);
    assert.equal(loaded.calls.updateMode, 1);
    assert.equal(loaded.calls.restartLinux.length, 0);

    await pending();
    assert.deepEqual(loaded.calls.restartLinux, [
      [
        {
          hostProjectDir: '/host/project',
          helperImage: 'docker.io/library/docker:28',
        },
      ],
    ]);
    assert.equal(loaded.calls.restartWindows.length, 0);
  });

  it('restarts the whole stack on Windows with the helper image', async () => {
    const loaded = load({
      env: { IS_WINDOWS: 'TRUE', HELPER_IMAGE_BASE: 'helper:win' },
    });
    await run(loaded, { action: 'restart', ids: [] });
    await pending();
    assert.deepEqual(loaded.calls.restartWindows, [
      [{ hostProjectDir: '/host/project', helperImage: 'helper:win' }],
    ]);
    assert.equal(loaded.calls.restartLinux.length, 0);
  });

  it('logs a failed full restart instead of crashing', async () => {
    const loaded = load({ restartError: new Error('helper failed') });
    const reply = await run(loaded, { action: 'restart', ids: [] });
    await pending();
    await pending();
    assert.equal(reply.statusCode, 200);
    assert.equal(loaded.calls.restartLinux.length, 1);
    assert.ok(
      loaded.calls.logs.includes(
        'error: [conductor-restart] full restart failed',
      ),
    );
  });

  it('reports the images it kept so the restart would not change their version', async () => {
    const loaded = load({
      pins: [
        {
          service: 'gluesync-core-hub',
          coreHub: true,
          composeImage: 'molo17/gluesync-core-hub:2.3.1.3',
          runningImage: 'molo17/gluesync-core-hub:2.3.1.4',
          composeIs: 'older',
        },
        {
          service: 'gluesync-mssql-ee',
          coreHub: false,
          composeImage: 'molo17/gluesync-mssql-ee:2.3.2.0',
          runningImage: 'molo17/gluesync-mssql-ee:2.3.1.4',
          composeIs: 'newer',
        },
      ],
    });
    const reply = await run(loaded, { action: 'restart', ids: [] });

    assert.equal(reply.statusCode, 200);
    assert.equal(loaded.calls.pinned, 1);
    const [all, kept] = body(reply).data.containers;
    assert.equal(all.id, 'ALL');
    assert.equal(kept.id, 'gluesync-core-hub');
    assert.equal(kept.status, 'OK');
    assert.match(kept.message, /Kept molo17\/gluesync-core-hub:2\.3\.1\.4/);
    assert.match(kept.message, /2\.3\.1\.3/);
    assert.match(kept.message, /would have downgraded gluesync-core-hub/);
    const agent = body(reply).data.containers[2];
    assert.match(agent.message, /would have upgraded gluesync-mssql-ee/);
  });

  it('does not restart when the running images cannot be checked', async () => {
    const loaded = load({ pins: new Error('engine went away') });
    const reply = await run(loaded, { action: 'restart', ids: [] });
    await pending();

    assert.equal(reply.statusCode, 500);
    assert.equal(loaded.calls.updateMode, 0);
    assert.equal(loaded.calls.restartLinux.length, 0);

    // Nothing left marked as running: the next request is checked again,
    // not refused as a second restart
    const retried = await run(loaded, { action: 'restart', ids: [] });
    assert.equal(retried.statusCode, 500);
    assert.equal(loaded.calls.pinned, 2);
  });

  it('refuses a second full restart while the first one runs (2026-11-07)', async () => {
    const helper = { done: () => {} };
    const loaded = load({
      restartRuns: new Promise<void>(resolve => {
        helper.done = resolve;
      }),
    });

    const first = await run(loaded, { action: 'restart', ids: [] });
    await pending();
    // The gate is free: the first reply went out before the helper finished
    const second = await run(loaded, { action: 'restart', ids: [] });

    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 409);
    assert.equal(
      body(second).error,
      'A full stack restart is already in progress',
    );
    assert.equal(loaded.calls.restartLinux.length, 1);
    assert.equal(loaded.calls.pinned, 1);
    assert.ok(
      loaded.calls.logs.includes(
        'warn: [conductor-restart] refused: a full stack restart is already running',
      ),
    );

    helper.done();
    await pending();
    await pending();
    const third = await run(loaded, { action: 'restart', ids: [] });
    assert.equal(third.statusCode, 200);
  });

  it('refuses a full restart while the helper of another conductor runs', async () => {
    const loaded = load();
    const reply = await run(loaded, { action: 'restart', ids: [] }, {
      listContainers: async () => [{ Created: 1_794_052_310 }],
    } as Docker);

    assert.equal(reply.statusCode, 409);
    assert.match(body(reply).details, /2026-11-07T11:51:50/);
    assert.equal(loaded.calls.pinned, 0);
  });

  it('reboots only the conductor after the reply when it is the only id', async () => {
    const loaded = load();
    const reply = await run(loaded, {
      action: 'restart',
      ids: ['gluesync-conductor'],
    });
    assert.deepEqual(body(reply).data.containers, [
      {
        id: 'gluesync-conductor',
        status: 'OK',
        message: 'Conductor gluesync-conductor restart initiated.',
      },
    ]);
    assert.equal(loaded.calls.updateMode, 1);
    assert.equal(loaded.calls.reboot.length, 0);

    await pending();
    assert.equal(loaded.calls.reboot.length, 1);
    const [params] = loaded.calls.reboot[0] as [Record<string, unknown>];
    assert.equal(params.hostProjectDir, '/host/project');
    assert.equal(params.serviceName, 'gluesync-conductor');
    assert.equal(params.helperImage, 'docker.io/library/docker:cli');
    (params.log as (m: string) => void)('rebooting');
    assert.ok(loaded.calls.logs.includes('info: 2'));
  });

  it('uses the Windows helper image for the conductor reboot', async () => {
    const loaded = load({
      env: { IS_WINDOWS: 'true', HELPER_IMAGE_BASE: 'helper:win' },
    });
    await run(loaded, { action: 'restart', ids: ['gluesync-conductor'] });
    await pending();
    const [params] = loaded.calls.reboot[0] as [Record<string, unknown>];
    assert.equal(params.helperImage, 'helper:win');
  });

  it('logs a failed conductor reboot', async () => {
    const loaded = load({ rebootError: new Error('no docker') });
    await run(loaded, { action: 'restart', ids: ['gluesync-conductor'] });
    await pending();
    await pending();
    assert.ok(
      loaded.calls.logs.includes(
        'error: [conductor-restart] autoReboot failed',
      ),
    );
  });

  it('restarts the other services now and reports their failures', async () => {
    const restarted: string[] = [];
    const loaded = load({
      actions: {
        restart: async (id: string) => {
          if (id === 'bad') {
            throw new Error('no such container');
          }
          restarted.push(id);
          return `${id} restarted`;
        },
      },
    });
    const reply = await run(loaded, { action: 'restart', ids: ['a', 'bad'] });
    assert.deepEqual(restarted, ['a']);
    assert.deepEqual(body(reply).data.containers, [
      { id: 'a', status: 'OK', message: 'a restarted' },
      { id: 'bad', status: 'ERROR', message: 'no such container' },
    ]);
    await pending();
    assert.equal(loaded.calls.updateMode, 0);
    assert.equal(loaded.calls.reboot.length, 0);
  });

  it('restarts the listed services, then the conductor after the reply', async () => {
    const restarted: string[] = [];
    const loaded = load({
      actions: {
        restart: async (id: string) => {
          restarted.push(id);
          return `${id} restarted`;
        },
      },
    });
    const reply = await run(loaded, {
      action: 'restart',
      ids: ['a', 'gluesync-conductor', 'b'],
    });
    assert.deepEqual(restarted, ['a', 'b']);
    assert.deepEqual(
      body(reply).data.containers.map((c: { id: string }) => c.id),
      ['a', 'b', 'gluesync-conductor'],
    );
    assert.equal(loaded.calls.updateMode, 1);
    await pending();
    assert.equal(loaded.calls.reboot.length, 1);
  });
});

describe('doContainersAction update', () => {
  // Grafana 1.0 runs, 0.9 is its older image; nginx is not the stack's
  const grafanaHost = () =>
    fakeImageStore(
      [
        { id: 'grafana-1', tags: ['grafana:1.0'] },
        { id: 'grafana-0', tags: ['grafana:0.9'], mb: 3 },
        { id: 'nginx', tags: ['nginx:1.27'], mb: 100 },
      ],
      ['grafana-1'],
    );

  it('reconciles the compose file with the running images before taking the rollback images (GS-1485)', async () => {
    const loaded = load({
      compose: {
        services: { 'gluesync-core-hub': { image: 'molo17/core:2.3.2.0' } },
      },
      reconciled: {
        services: { 'gluesync-core-hub': { image: 'molo17/core:2.3.2.1' } },
      },
    });
    await run(loaded, { action: 'update', ids: [] });

    assert.deepEqual(loaded.calls.order.slice(0, 2), [
      'reconcile',
      'read compose',
    ]);
    const [withImages] = loaded.calls.createActions[1] as [
      { previousImages: unknown },
    ];
    assert.deepEqual(withImages.previousImages, {
      'gluesync-core-hub': 'molo17/core:2.3.2.1',
    });
    const [, composeForBulk] = loaded.calls.bulk[0] as [unknown, unknown];
    assert.deepEqual(composeForBulk, {
      services: { 'gluesync-core-hub': { image: 'molo17/core:2.3.2.1' } },
    });
  });

  it('makes Prometheus scrape Chronos with one try under the update, and says so', async () => {
    const loaded = load({
      chronosScrape: [
        {
          action: 'add',
          reason: 'scraping gluesync-chronos:1717',
          prometheus: 'prometheus',
        },
      ],
    });
    const reply = await run(loaded, { action: 'update', ids: [] });

    assert.equal(loaded.calls.chronosScrape.length, 1);
    const [inline] = loaded.calls.chronosScrape;
    assert.equal(inline.attempts, 1);
    // The update holds the lock already: the change runs right away
    assert.equal(await inline.exclusive(async () => 'ran'), 'ran');
    assert.deepEqual(
      body(reply).data.containers.find(
        (c: { id: string }) => c.id === 'prometheus',
      ),
      {
        id: 'prometheus',
        status: 'OK',
        message:
          'Prometheus now scrapes Chronos metrics (scraping gluesync-chronos:1717).',
      },
    );
  });

  it('tries Chronos again after the reply, under the lock, when it did not answer yet', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const loaded = load({
        chronosScrape: [
          { action: 'no-metrics', reason: 'gluesync-chronos does not serve' },
        ],
      });
      const reply = await run(loaded, { action: 'update', ids: [] });

      assert.equal(reply.statusCode, 200);
      assert.equal(loaded.calls.chronosScrape.length, 1);

      mock.timers.tick(5000);
      await new Promise(setImmediate);

      assert.equal(loaded.calls.chronosScrape.length, 2);
      const later = loaded.calls.chronosScrape[1];
      assert.equal(later.attempts, 5);
      assert.equal(await later.exclusive(async () => loaded.isRunning()), true);
    } finally {
      mock.timers.reset();
    }
  });

  it('wires the error pages of the new proxy image before the update recreates the proxy, not after', async () => {
    const loaded = load({
      compose: {
        services: {
          'reverse-proxy': { image: 'molo17/traefik:3.6.2' },
          grafana: { image: 'molo17/grafana:13' },
        },
      },
    });
    await run(loaded, { action: 'update', ids: ['reverse-proxy'] });

    const [withHook] = loaded.calls.createActions[1] as [
      { beforeRecreate?: (id: string) => Promise<void> },
    ];
    // The heal after the update runs as before
    assert.deepEqual(loaded.calls.proxyHeals, [{ reason: 'update' }]);

    await withHook.beforeRecreate?.('grafana');
    assert.equal(loaded.calls.proxyHeals.length, 1);

    await withHook.beforeRecreate?.('reverse-proxy');
    assert.deepEqual(loaded.calls.proxyHeals.at(-1), {
      reason: 'update',
      recreate: false,
    });
  });

  it('passes no hook before the recreate on Swarm', async () => {
    const loaded = load({
      orchestrator: { mode: 'swarm', isManager: true, namespace: 'gs' },
      compose: {
        services: { 'reverse-proxy': { image: 'molo17/traefik:3.6.2' } },
      },
    });
    await run(loaded, { action: 'update', ids: ['reverse-proxy'] });

    const [options] = loaded.calls.createActions[1] as [
      { beforeRecreate?: unknown },
    ];
    assert.equal(options.beforeRecreate, undefined);
  });

  it('updates anyway when the reconcile fails', async () => {
    const loaded = load({ reconcileError: new Error('disk') });
    const reply = await run(loaded, { action: 'update', ids: [] });

    assert.equal(reply.statusCode, 200);
    assert.equal(loaded.calls.bulk.length, 1);
    assert.ok(
      loaded.calls.logs.some(
        l => l.startsWith('error: ') && l.includes('compose-reconcile'),
      ),
    );
  });

  it('does not reconcile on Swarm: the stack file is the source of truth', async () => {
    const loaded = load({
      orchestrator: { mode: 'swarm', isManager: true, namespace: 'gs' },
    });
    await run(loaded, { action: 'update', ids: [] });

    assert.equal(loaded.calls.order.includes('reconcile'), false);
  });

  it('updates the requested ids and keeps the previous images for rollback', async () => {
    const loaded = load({
      compose: {
        services: { grafana: { image: 'grafana:1' }, odd: undefined },
      },
      bulk: {
        orderedIds: ['grafana', 'chronos'],
        results: [
          { status: 'fulfilled', value: 'grafana updated' },
          { status: 'rejected', reason: { err: 'pull failed' } },
        ],
      },
    });
    const reply = await run(
      loaded,
      { action: 'update', ids: ['grafana', 'chronos'], releaseChannel: 'beta' },
      grafanaHost().docker,
    );

    assert.equal(reply.statusCode, 200);
    assert.deepEqual(body(reply), {
      success: true,
      data: {
        pruneResult:
          'Pruned 1 images, and reclaimed 3.00 MB disk space successfully',
        containers: [
          { id: 'grafana', status: 'OK', message: 'grafana updated' },
          { id: 'chronos', status: 'ERROR', message: 'pull failed' },
        ],
      },
    });
    const [, , bulkIds, channel] = loaded.calls.bulk[0] as [
      unknown,
      unknown,
      string[],
      string,
    ];
    assert.deepEqual(bulkIds, ['grafana', 'chronos']);
    assert.equal(channel, 'beta');
    const [withImages] = loaded.calls.createActions[1] as [
      { previousImages: unknown },
    ];
    assert.deepEqual(withImages.previousImages, {
      grafana: 'grafana:1',
      odd: undefined,
    });
    assert.equal(loaded.calls.conductorOnly.length, 0);
  });

  it('restarts the Conductor once the update has replied, when the update asked for it (Core Hub on Windows)', async () => {
    const loaded = load({
      conductorRestart: true,
      env: { IS_WINDOWS: 'true', HELPER_IMAGE_BASE: 'helper:win' },
    });
    const reply = await run(loaded, { action: 'update', ids: [] });

    assert.equal(reply.statusCode, 200);
    // The whole update ran first: the bulk update, then the reply
    assert.equal(loaded.calls.bulk.length, 1);
    assert.equal(loaded.calls.updateMode, 1);
    assert.equal(loaded.calls.reboot.length, 0);
    await pending();
    assert.equal(loaded.calls.reboot.length, 1);
    const [params] = loaded.calls.reboot[0] as [Record<string, unknown>];
    assert.equal(params.serviceName, 'gluesync-conductor');
    assert.equal(params.helperImage, 'helper:win');
    const options = loaded.calls.bulk[0][4] as Record<string, unknown>;
    assert.equal(typeof options.conductorRestarts, 'function');
  });

  it('restarts the Conductor after a failed update too, when the update asked for it', async () => {
    const loaded = load({
      conductorRestart: true,
      bulkError: new Error('compose file unreadable'),
    });
    const reply = await run(loaded, { action: 'update', ids: [] });

    assert.equal(reply.statusCode, 500);
    await pending();
    assert.equal(loaded.calls.reboot.length, 1);
  });

  it('does not restart the Conductor after an update that did not ask for it', async () => {
    const loaded = load();
    await run(loaded, { action: 'update', ids: [] });
    await pending();
    assert.equal(loaded.calls.reboot.length, 0);
    assert.equal(loaded.calls.updateMode, 0);
  });

  it('defaults to the ga channel and copes with a compose file without services', async () => {
    const loaded = load({ compose: {} });
    const reply = await run(loaded, { action: 'update', ids: ['a'] });
    assert.equal(reply.statusCode, 200);
    const [, , , channel] = loaded.calls.bulk[0] as [
      unknown,
      unknown,
      unknown,
      string,
    ];
    assert.equal(channel, 'ga');
    const [withImages] = loaded.calls.createActions[1] as [
      { previousImages: unknown },
    ];
    assert.deepEqual(withImages.previousImages, {});
  });

  it('updates only chronos for "update all" when a chronos release is out', async () => {
    const loaded = load({
      modules: {
        'gluesync-chronos': {
          needsUpdate: true,
          id: 'gluesync-chronos',
          availableVersion: '0.2.3',
        },
      },
    });
    await run(loaded, { action: 'update', ids: [] });
    const [, , bulkIds] = loaded.calls.bulk[0] as [unknown, unknown, string[]];
    assert.deepEqual(bulkIds, ['gluesync-chronos']);
  });

  it('keeps an empty id list for "update all" when chronos is current', async () => {
    const loaded = load();
    await run(loaded, { action: 'update', ids: [] });
    const [, , bulkIds] = loaded.calls.bulk[0] as [unknown, unknown, string[]];
    assert.deepEqual(bulkIds, []);
  });

  const conductorOut = {
    'gluesync-conductor': {
      needsUpdate: true,
      id: 'gluesync-conductor',
      availableVersion: '1.9.0',
    },
  };

  it('updates the conductor alone for "update all" while a conductor release is out', async () => {
    const loaded = load({ modules: conductorOut });
    const reply = await run(loaded, { action: 'update', ids: [] });
    assert.equal(loaded.calls.bulk.length, 0);
    assert.equal(loaded.calls.conductorOnly.length, 1);
    assert.deepEqual(body(reply).data.containers, [
      { id: 'gluesync-conductor', status: 'OK', message: 'conductor updated' },
    ]);
  });

  it('updates the conductor alone when it is the only id', async () => {
    const loaded = load({ modules: conductorOut });
    await run(loaded, { action: 'update', ids: ['gluesync-conductor'] });
    assert.equal(loaded.calls.conductorOnly.length, 1);
    assert.equal(loaded.calls.bulk.length, 0);
  });

  it('goes through the bulk update when other ids come with the conductor', async () => {
    const loaded = load({ modules: conductorOut });
    await run(loaded, {
      action: 'update',
      ids: ['gluesync-conductor', 'grafana'],
    });
    assert.equal(loaded.calls.conductorOnly.length, 0);
    assert.equal(loaded.calls.bulk.length, 1);
  });

  it('goes through the bulk update for another single id while the conductor is out', async () => {
    const loaded = load({ modules: conductorOut });
    await run(loaded, { action: 'update', ids: ['grafana'] });
    assert.equal(loaded.calls.conductorOnly.length, 0);
    assert.equal(loaded.calls.bulk.length, 1);
  });

  it('adds nothing to the reply when the prune removed no image', async () => {
    const reply = await run(load(), { action: 'update', ids: ['a'] });
    assert.equal('pruneResult' in body(reply).data, false);
    assert.equal('pruneError' in body(reply).data, false);
  });

  it('reports a failed prune without failing the update', async () => {
    const reply = await run(
      load({ compose: { services: { a: { image: 'molo17/a:1.0' } } } }),
      { action: 'update', ids: ['a'] },
      {
        listImages: async () => {
          throw new Error('prune denied');
        },
      },
    );
    assert.equal(reply.statusCode, 200);
    assert.equal(body(reply).data.pruneError, 'prune denied');
    assert.equal(body(reply).data.containers.length, 1);
  });

  it('prunes only older images of the stack, never the other unused images of the host (16 Dec 2026)', async () => {
    const host = grafanaHost();
    const reply = await run(
      load({ compose: { services: { grafana: { image: 'grafana:1' } } } }),
      { action: 'update', ids: ['grafana'] },
      host.docker,
    );

    assert.deepEqual(host.pruneCalls, []);
    assert.deepEqual(host.remaining().sort(), ['grafana-1', 'nginx']);
    assert.equal(
      body(reply).data.pruneResult,
      'Pruned 1 images, and reclaimed 3.00 MB disk space successfully',
    );
  });

  it('prunes the nameless image a stack container ran before the update', async () => {
    // The update pulls grafana:1.0 again: the old image keeps no name
    const host = fakeImageStore(
      [{ id: 'grafana-new', tags: ['grafana:1.0'] }, { id: 'grafana-old' }],
      ['grafana-new'],
    );
    const loaded = load({
      compose: { services: { grafana: { image: 'grafana:1.0' } } },
    });
    await run(loaded, { action: 'update', ids: ['grafana'] }, {
      ...host.docker,
      // Before the update the grafana container runs the old image
      listContainers: async () =>
        loaded.calls.bulk.length === 0
          ? [
              {
                Id: 'grafana',
                ImageID: 'grafana-old',
                Labels: {
                  'com.docker.compose.service': 'grafana',
                  'com.docker.compose.project': 'gluesync',
                },
              },
            ]
          : [{ ImageID: 'grafana-new', Labels: {} }],
      // The project of the Conductor's own container
      getContainer: () => ({
        inspect: async () => ({
          Config: { Labels: { 'com.docker.compose.project': 'gluesync' } },
        }),
      }),
    } as unknown as PruneDocker);

    assert.deepEqual(host.remaining(), ['grafana-new']);
  });

  it('logs a Docker error reading its own compose project and still prunes by version', async () => {
    const host = grafanaHost();
    const loaded = load({
      compose: { services: { grafana: { image: 'grafana:1.0' } } },
    });
    await run(loaded, { action: 'update', ids: ['grafana'] }, {
      ...host.docker,
      getContainer: () => ({
        inspect: async () => {
          throw new Error('docker is not answering');
        },
      }),
    } as unknown as PruneDocker);

    assert.ok(
      loaded.calls.logs.some(
        line =>
          line.startsWith('warn:') &&
          line.includes("could not read the Conductor's own compose project") &&
          line.includes('docker is not answering'),
      ),
    );
    assert.deepEqual(host.remaining().sort(), ['grafana-1', 'nginx']);
  });

  ['off', 'all'].forEach(mode => {
    it(`UPDATE_IMAGE_PRUNE=${mode} reads nothing of the stack before the update`, async () => {
      const host = grafanaHost();
      const reads: string[] = [];
      await run(
        load({
          env: { UPDATE_IMAGE_PRUNE: mode },
          compose: { services: { grafana: { image: 'grafana:1.0' } } },
        }),
        { action: 'update', ids: ['grafana'] },
        {
          ...host.docker,
          listContainers: async (options: unknown) => {
            reads.push('listContainers');
            return host.docker.listContainers(options as never);
          },
          getContainer: () => ({
            inspect: async () => {
              reads.push('inspect');
              return { Config: { Labels: {} } };
            },
          }),
        } as unknown as PruneDocker,
      );

      assert.deepEqual(reads, []);
    });
  });

  it('UPDATE_IMAGE_PRUNE=off prunes nothing', async () => {
    const host = grafanaHost();
    const reply = await run(
      load({
        env: { UPDATE_IMAGE_PRUNE: 'off' },
        compose: { services: { grafana: { image: 'grafana:1' } } },
      }),
      { action: 'update', ids: ['grafana'] },
      host.docker,
    );

    assert.deepEqual(host.removals, []);
    assert.deepEqual(host.pruneCalls, []);
    assert.equal('pruneResult' in body(reply).data, false);
  });

  it('UPDATE_IMAGE_PRUNE=all prunes every unused image, as before', async () => {
    const host = grafanaHost();
    await run(
      load({ env: { UPDATE_IMAGE_PRUNE: 'all' } }),
      { action: 'update', ids: ['grafana'] },
      host.docker,
    );

    assert.deepEqual(host.pruneCalls, [
      { force: true, filters: { dangling: { false: true } } },
    ]);
  });

  it('adds an item when grafana was recreated with the embedded dashboard', async () => {
    const loaded = load({ grafana: { applied: true, serviceId: 'grafana' } });
    const reply = await run(loaded, { action: 'update', ids: ['a'] });
    assert.deepEqual(body(reply).data.containers, [
      { id: 'a', status: 'OK', message: 'a updated' },
      {
        id: 'grafana',
        status: 'OK',
        message: 'Grafana recreated with embedded dashboard (volumes removed).',
      },
    ]);
  });
});

describe('doContainersAction update on a disaster-recovery host', () => {
  const DETAILS =
    'Update the sites one at a time with Gluesync Control, standby first, then a planned switchover. See https://docs.molo17.com/gluesync/latest/ (upgrade a disaster-recovery pair).';

  const drCompose = (environment: unknown) => ({
    services: {
      'gluesync-core-hub': {
        image: 'molo17/gluesync-core-hub:2.3.1',
        environment,
      },
      'gluesync-chronos': { image: 'molo17/gluesync-chronos:0.2.4' },
      'gluesync-mssql-ct': { image: 'molo17/gluesync-mssql-ct:2.3.1' },
    },
  });

  const assertRefused = (
    loaded: ReturnType<typeof load>,
    reply: Reply,
  ): void => {
    assert.equal(reply.statusCode, 409);
    assert.deepEqual(body(reply), {
      success: false,
      error: 'Disaster recovery is enabled on this Core Hub',
      details: DETAILS,
    });
    // Only the generic action lookup: no update action, no version check, no
    // compose rewrite, no pull, no migration, no prune
    assert.equal(loaded.calls.createActions.length, 1);
    assert.deepEqual(loaded.calls.checked, []);
    assert.equal(loaded.calls.bulk.length, 0);
    assert.equal(loaded.calls.conductorOnly.length, 0);
    assert.equal(loaded.calls.migration.length, 0);
    assert.equal(loaded.calls.grafana.length, 0);
    assert.equal(loaded.calls.updateMode, 0);
  };

  it('refuses Core Hub with 409 when GS_DR_ENABLED is true in a list', async () => {
    const loaded = load({
      compose: drCompose(['GS_DR_ENABLED=true']),
      actions: { update: async () => assert.fail('pulled') },
    });
    const reply = await run(loaded, {
      action: 'update',
      ids: ['gluesync-core-hub'],
    });

    assertRefused(loaded, reply);
  });

  it('refuses Chronos with 409 when GS_DR_ENABLED is true in a map', async () => {
    const loaded = load({
      compose: drCompose({ GS_DR_ENABLED: 'TRUE' }),
    });
    const reply = await run(loaded, {
      action: 'update',
      ids: ['gluesync-mssql-ct', 'gluesync-chronos'],
    });

    assertRefused(loaded, reply);
  });

  it('refuses "update all"', async () => {
    const loaded = load({ compose: drCompose(['GS_DR_ENABLED=true']) });
    const reply = await run(loaded, { action: 'update', ids: [] });

    assertRefused(loaded, reply);
  });

  it('refuses a Core Hub with the migration due, before migrating', async () => {
    const loaded = load({
      compose: drCompose(['GS_DR_ENABLED=true']),
      needsMigration: true,
    });
    const reply = await run(loaded, {
      action: 'update',
      ids: ['gluesync-core-hub'],
    });

    assertRefused(loaded, reply);
  });

  it('updates Core Hub on the standby of a pair run without draining its pipelines', async () => {
    const loaded = load({
      compose: drCompose(['GS_DR_ENABLED=true']),
      drRole: 'STANDBY',
    });
    const reply = await run(loaded, {
      action: 'update',
      ids: ['gluesync-core-hub'],
      pairRunId: 'pair-run-1',
    });

    assert.equal(reply.statusCode, 200);
    assert.equal(loaded.calls.bulk.length, 1);
    const options = loaded.calls.bulk[0][4] as Record<string, unknown>;
    assert.equal('pipelineMaintenance' in options, false);
  });

  it('still refuses Core Hub with a pair run ID on the active site', async () => {
    const loaded = load({
      compose: drCompose(['GS_DR_ENABLED=true']),
      drRole: 'ACTIVE',
      actions: { update: async () => assert.fail('pulled') },
    });
    const reply = await run(loaded, {
      action: 'update',
      ids: ['gluesync-core-hub'],
      pairRunId: 'pair-run-1',
    });

    assert.equal(reply.statusCode, 409);
    assert.equal(loaded.calls.bulk.length, 0);
  });

  it('puts the reason of a refused standby update in front of the details', async () => {
    const loaded = load({
      compose: drCompose(['GS_DR_ENABLED=true']),
      drRole: 'ACTIVE',
      drReason: 'Core Hub reports ACTIVE on its control port',
    });
    const reply = await run(loaded, {
      action: 'update',
      ids: ['gluesync-core-hub'],
      pairRunId: 'pair-run-1',
    });

    assert.equal(reply.statusCode, 409);
    assert.equal(
      (body(reply) as { details: string }).details,
      `Core Hub reports ACTIVE on its control port. ${DETAILS}`,
    );
  });

  it('updates the agents and the conductor as usual', async () => {
    const loaded = load({ compose: drCompose(['GS_DR_ENABLED=true']) });
    const reply = await run(loaded, {
      action: 'update',
      ids: ['gluesync-mssql-ct'],
    });

    assert.equal(reply.statusCode, 200);
    assert.equal(loaded.calls.bulk.length, 1);
  });

  it('updates the conductor alone when it is the only id', async () => {
    const loaded = load({
      compose: drCompose(['GS_DR_ENABLED=true']),
      modules: {
        'gluesync-conductor': {
          needsUpdate: true,
          id: 'gluesync-conductor',
          availableVersion: '3.0.0',
        },
      },
    });
    const reply = await run(loaded, {
      action: 'update',
      ids: ['gluesync-conductor'],
    });

    assert.equal(reply.statusCode, 200);
    assert.equal(loaded.calls.conductorOnly.length, 1);
  });

  it('updates Core Hub as before when disaster recovery is off or absent', async () => {
    await Promise.all(
      [['GS_DR_ENABLED=false'], ['JAVA_OPTS=-Xmx4g'], undefined].map(
        async environment => {
          const loaded = load({ compose: drCompose(environment) });
          const reply = await run(loaded, {
            action: 'update',
            ids: ['gluesync-core-hub'],
          });

          assert.equal(reply.statusCode, 200);
          assert.equal(loaded.calls.bulk.length, 1);
        },
      ),
    );
  });

  it('does not stop a restart', async () => {
    const loaded = load({
      compose: drCompose(['GS_DR_ENABLED=true']),
      actions: { restart: async () => 'restarted' },
    });
    const reply = await run(loaded, {
      action: 'restart',
      ids: ['gluesync-core-hub'],
    });

    assert.equal(reply.statusCode, 200);
  });
});

describe('doContainersAction migration', () => {
  const eligible = {
    'gluesync-core-hub': ok('gluesync-core-hub'),
  };

  it('runs the v2 migration when every module is current and one is needed', async () => {
    const loaded = load({
      modules: {
        'gluesync-core-hub': {
          needsUpdate: true,
          id: 'gluesync-core-hub',
          availableVersion: '2.2.1-ga',
        },
      },
      needsMigration: true,
    });
    const reply = await run(loaded, {
      action: 'update',
      ids: ['a'],
      releaseChannel: 'ga',
    });
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(body(reply), {
      success: true,
      data: {
        containers: [
          { id: 'ALL', status: 'OK', message: 'v2 Migration complete' },
        ],
      },
    });
    const [ids, channel, isWindows, helperImage] = loaded.calls
      .migration[0] as [string[], string, boolean, string];
    assert.deepEqual(ids, ['a']);
    assert.equal(channel, 'ga');
    assert.equal(isWindows, false);
    assert.equal(helperImage, '');
    assert.equal(loaded.calls.bulk.length, 0);
  });

  it('passes the Windows settings to the migration', async () => {
    const loaded = load({
      env: { IS_WINDOWS: 'true', HELPER_IMAGE_BASE: 'helper:win' },
      modules: eligible,
      needsMigration: true,
    });
    await run(loaded, { action: 'update', ids: [] });
    const [, , isWindows, helperImage] = loaded.calls.migration[0] as [
      unknown,
      unknown,
      boolean,
      string,
    ];
    assert.equal(isWindows, true);
    assert.equal(helperImage, 'helper:win');
  });

  it('answers 500 when the migration fails', async () => {
    const loaded = load({
      needsMigration: true,
      migrationError: new Error('compose down failed'),
    });
    const reply = await run(loaded, { action: 'update', ids: [] });
    assert.equal(reply.statusCode, 500);
    assert.deepEqual(body(reply), {
      success: false,
      error: 'Migration failed',
      details: 'compose down failed',
    });
  });

  it('answers 500 with the text of a non-Error migration failure', async () => {
    const loaded = load({ needsMigration: true, migrationError: 'boom' });
    const reply = await run(loaded, { action: 'update', ids: [] });
    assert.equal(body(reply).details, 'boom');
  });

  it('updates normally when no migration is needed', async () => {
    const loaded = load({ needsMigration: false });
    await run(loaded, { action: 'update', ids: ['a'] });
    assert.equal(loaded.calls.migration.length, 0);
    assert.equal(loaded.calls.bulk.length, 1);
  });

  it('does not migrate while the conductor itself needs an update', async () => {
    const loaded = load({
      needsMigration: true,
      modules: {
        'gluesync-conductor': {
          needsUpdate: true,
          id: 'gluesync-conductor',
          availableVersion: '1.9.0',
        },
      },
    });
    await run(loaded, { action: 'update', ids: [] });
    assert.equal(loaded.calls.migration.length, 0);
    assert.equal(loaded.calls.conductorOnly.length, 1);
  });

  it('does not migrate while chronos needs an update', async () => {
    const loaded = load({
      needsMigration: true,
      modules: {
        'gluesync-chronos': {
          needsUpdate: true,
          id: 'gluesync-chronos',
          availableVersion: '0.2.3',
        },
      },
    });
    await run(loaded, { action: 'update', ids: ['a'] });
    assert.equal(loaded.calls.migration.length, 0);
    assert.equal(loaded.calls.bulk.length, 1);
  });

  it('does not migrate to a core hub older than 2.2.0', async () => {
    const loaded = load({
      needsMigration: true,
      modules: {
        'gluesync-core-hub': {
          needsUpdate: true,
          id: 'gluesync-core-hub',
          availableVersion: '2.1.9',
        },
      },
    });
    await run(loaded, { action: 'update', ids: ['a'] });
    assert.equal(loaded.calls.migration.length, 0);
    assert.equal(loaded.calls.bulk.length, 1);
  });

  it('looks the core hub up under CORE_HUB_NAME', async () => {
    const loaded = load({ env: { CORE_HUB_NAME: 'custom-hub' } });
    await run(loaded, { action: 'update', ids: ['a'] });
    assert.deepEqual(loaded.calls.checked, [
      'gluesync-conductor',
      'gluesync-chronos',
      'custom-hub',
    ]);
  });

  it('assumes no migration when the core hub lookup fails', async () => {
    const loaded = load({
      needsMigration: true,
      modules: { 'gluesync-core-hub': new Error('registry down') },
    });
    const reply = await run(loaded, { action: 'update', ids: ['a'] });
    assert.equal(reply.statusCode, 200);
    assert.equal(loaded.calls.migration.length, 0);
    assert.ok(
      loaded.calls.logs.some(
        l => l.startsWith('warn:') && l.includes('registry down'),
      ),
    );
  });

  it('assumes no migration when the core hub has no version on offer', async () => {
    const loaded = load({
      needsMigration: true,
      modules: { 'gluesync-core-hub': null },
    });
    await run(loaded, { action: 'update', ids: ['a'] });
    assert.equal(loaded.calls.migration.length, 0);
    assert.equal(loaded.calls.bulk.length, 1);
  });

  it('logs the lookup failure text even when it is not an Error', async () => {
    const loaded = load({
      modules: { 'gluesync-core-hub': 'offline' as unknown as Error },
    });
    const reply = await run(loaded, { action: 'update', ids: ['a'] });
    assert.equal(reply.statusCode, 200);
  });
});

describe('doContainersAction update disk pre-flight', () => {
  const full = () =>
    load({
      availableBytes: 10,
      modules: {
        'gluesync-conductor': {
          needsUpdate: true,
          id: 'gluesync-conductor',
          availableVersion: '3.0.0',
        },
      },
    });

  it('checks the compose file system before reading anything', async () => {
    const loaded = load();
    const reply = await run(loaded, { action: 'update', ids: ['a'] });
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(loaded.calls.freeSpace, [
      [['/host/project/docker-compose.yml'], 1000],
    ]);
  });

  it('refuses the update when the disk is too full, touching nothing', async () => {
    const loaded = full();
    const reply = await run(loaded, { action: 'update', ids: [] });
    assert.equal(reply.statusCode, 507);
    assert.equal(body(reply).success, false);
    assert.equal(body(reply).error, 'Failed to do containers action');
    assert.match(body(reply).details, /not enough free disk space/);
    assert.match(body(reply).details, /docker-compose\.yml/);
    assert.equal(body(reply).diagnosis.code, 'DISK_FULL');
    assert.deepEqual(body(reply).diagnosis.params, {
      path: '/host/project/docker-compose.yml',
      neededBytes: 1000,
      availableBytes: 10,
    });
    assert.equal(loaded.calls.createActions.length, 1); // the generic action lookup only
    assert.deepEqual(loaded.calls.checked, []);
    assert.equal(loaded.calls.bulk.length, 0);
    assert.equal(loaded.calls.conductorOnly.length, 0);
    assert.equal(loaded.calls.migration.length, 0);
    assert.equal(loaded.calls.updateMode, 0);
  });

  it('does not pre-flight other actions', async () => {
    const loaded = load({
      availableBytes: 10,
      actions: { stop: async () => 'stopped' },
    });
    const reply = await run(loaded, { action: 'stop', ids: ['a'] });
    assert.equal(reply.statusCode, 200);
    assert.equal(loaded.calls.freeSpace.length, 0);
  });
});

describe('doContainersAction failures on this install', () => {
  it('answers a kernel EDQUOT with the disk-full diagnosis', async () => {
    const quota = Object.assign(new Error('write EDQUOT'), {
      code: 'EDQUOT',
    });
    const reply = await run(load({ composeError: quota }), {
      action: 'update',
      ids: [],
    });

    assert.equal(reply.statusCode, 507);
    assert.equal(body(reply).diagnosis.code, 'DISK_FULL');
    assert.match(body(reply).details, /not enough free disk space/);
  });

  it('answers a corrupt compose file with its diagnosis', async () => {
    const reply = await run(
      load({
        composeError: new ComposeFileCorruptError(
          '/host/project/docker-compose.yml',
          'the file is empty',
        ),
      }),
      { action: 'update', ids: [] },
    );

    assert.equal(reply.statusCode, 500);
    assert.equal(body(reply).error, 'Failed to do containers action');
    assert.equal(body(reply).diagnosis.code, 'COMPOSE_FILE_CORRUPT');
    assert.deepEqual(body(reply).diagnosis.params, {
      path: '/host/project/docker-compose.yml',
      problem: 'the file is empty',
    });
  });

  it('keeps the disk-full diagnosis when the migration runs out of space', async () => {
    const reply = await run(
      load({
        needsMigration: true,
        migrationError: new DiskFullError('/host/project/.env', 4096, 0),
      }),
      { action: 'update', ids: [] },
    );

    assert.equal(reply.statusCode, 507);
    assert.equal(body(reply).error, 'Migration failed');
    assert.equal(body(reply).diagnosis.code, 'DISK_FULL');
  });
});

describe('doContainersAction on Docker Swarm', () => {
  const orchestrator = {
    mode: 'swarm',
    namespace: 'gs',
    selfService: 'gluesync-conductor',
    isManager: true,
  };
  const swarm = (options: Options = {}) => load({ orchestrator, ...options });

  it('answers 503 DOCKER_NOT_READY while the mode is not known', async () => {
    const loaded = load({
      orchestrator: null,
      actions: { stop: async () => 'x' },
    });
    const reply = await run(loaded, { action: 'stop', ids: ['a'] });

    assert.equal(reply.statusCode, 503);
    assert.equal(body(reply).success, false);
    assert.equal(body(reply).diagnosis.code, 'DOCKER_NOT_READY');
    assert.equal(loaded.calls.createActions.length, 0);
  });

  describe('restart', () => {
    it('restarts the whole stack after the reply, with no helper container', async () => {
      const loaded = swarm();
      const reply = await run(loaded, { action: 'restart', ids: [] });

      assert.equal(reply.statusCode, 200);
      assert.deepEqual(body(reply).data.containers, [
        { id: 'ALL', status: 'OK', message: 'Full stack restart initiated.' },
      ]);
      assert.equal(loaded.calls.swarmStackRestarts.length, 0);

      await pending();

      assert.equal(loaded.calls.swarmStackRestarts.length, 1);
      assert.deepEqual(loaded.calls.swarmStackRestarts[0][1], orchestrator);
      assert.equal(loaded.calls.restartLinux.length, 0);
      assert.equal(loaded.calls.restartWindows.length, 0);
      assert.equal(loaded.calls.reboot.length, 0);
      assert.equal(loaded.calls.updateMode, 0);
    });

    it('refuses a second full restart while the first rollout runs (2026-11-10)', async () => {
      const rollout = { done: () => {} };
      const loaded = swarm({
        restartRuns: new Promise<void>(resolve => {
          rollout.done = resolve;
        }),
      });

      const first = await run(loaded, { action: 'restart', ids: [] });
      await pending();
      // The gate is free: the first reply went out before the rollouts ended
      const second = await run(loaded, { action: 'restart', ids: [] });
      await pending();

      assert.equal(first.statusCode, 200);
      assert.equal(second.statusCode, 409);
      assert.equal(
        body(second).error,
        'A full stack restart is already in progress',
      );
      assert.match(body(second).details, /try again when the stack is back up/);
      assert.equal(loaded.calls.swarmStackRestarts.length, 1);
      assert.ok(
        loaded.calls.logs.includes(
          'warn: [conductor-restart] swarm: refused: a full stack restart is already running',
        ),
      );

      rollout.done();
      await pending();
      await pending();
    });

    it('accepts a new full restart once the rollout has finished', async () => {
      const rollout = { done: () => {} };
      const loaded = swarm({
        restartRuns: new Promise<void>(resolve => {
          rollout.done = resolve;
        }),
      });

      await run(loaded, { action: 'restart', ids: [] });
      await pending();
      rollout.done();
      await pending();
      await pending();

      const next = await run(loaded, { action: 'restart', ids: [] });
      await pending();

      assert.equal(next.statusCode, 200);
      assert.equal(loaded.calls.swarmStackRestarts.length, 2);
    });

    it('accepts a new full restart after a rollout that failed', async () => {
      const loaded = swarm({ restartError: new Error('rollout failed') });

      await run(loaded, { action: 'restart', ids: [] });
      await pending();
      await pending();

      const next = await run(loaded, { action: 'restart', ids: [] });
      await pending();

      assert.equal(next.statusCode, 200);
      assert.equal(loaded.calls.swarmStackRestarts.length, 2);
      assert.ok(
        loaded.calls.logs.some(
          l => l.startsWith('error: ') && l.includes('full restart failed'),
        ),
      );
    });

    it('restarts the conductor service itself after the reply, with no autoReboot', async () => {
      const loaded = swarm();
      const reply = await run(loaded, {
        action: 'restart',
        ids: ['gluesync-conductor'],
      });

      assert.deepEqual(body(reply).data.containers, [
        {
          id: 'gluesync-conductor',
          status: 'OK',
          message: 'Conductor gluesync-conductor restart initiated.',
        },
      ]);
      assert.deepEqual(loaded.calls.swarmForceUpdates, []);

      await pending();

      assert.deepEqual(loaded.calls.swarmForceUpdates, [
        'gs_gluesync-conductor',
      ]);
      assert.equal(loaded.calls.reboot.length, 0);
      assert.equal(loaded.calls.updateMode, 0);
    });

    it('restarts the listed services now and the conductor after the reply', async () => {
      const restarted: string[] = [];
      const loaded = swarm({
        actions: {
          restart: async (id: string) => {
            restarted.push(id);
            return `${id} restarted`;
          },
        },
      });
      const reply = await run(loaded, {
        action: 'restart',
        ids: ['grafana', 'gluesync-conductor'],
      });

      assert.deepEqual(restarted, ['grafana']);
      assert.equal(body(reply).data.containers.length, 2);
      assert.deepEqual(loaded.calls.swarmForceUpdates, []);

      await pending();

      assert.deepEqual(loaded.calls.swarmForceUpdates, [
        'gs_gluesync-conductor',
      ]);
      assert.equal(loaded.calls.reboot.length, 0);
    });
  });

  describe('update', () => {
    const conductorOut = {
      'gluesync-conductor': {
        needsUpdate: true,
        id: 'gluesync-conductor',
        availableVersion: '2.4.0',
      },
    };

    it('tells the helpers it is Swarm, never enables update mode, skips the prune', async () => {
      const loaded = swarm();
      let pruned = 0;
      const reply = await run(
        loaded,
        { action: 'update', ids: ['grafana'] },
        {
          pruneImages: async () => {
            pruned += 1;
            return { ImagesDeleted: [{}], SpaceReclaimed: 1 };
          },
          listImages: async () => {
            pruned += 1;
            return [];
          },
        },
      );

      assert.equal(reply.statusCode, 200);
      assert.equal(pruned, 0);
      assert.equal(body(reply).data.pruneResult, undefined);
      assert.equal((loaded.calls.bulk[0][4] as { swarm: boolean }).swarm, true);
      assert.equal(loaded.calls.updateMode, 0);
      assert.ok(
        loaded.calls.logs.some(l => /swarm mode: not pruning images/.test(l)),
      );
    });

    it('updates the conductor alone through the Swarm flag', async () => {
      const loaded = swarm({ modules: conductorOut });
      await run(loaded, { action: 'update', ids: [] });

      assert.deepEqual(loaded.calls.conductorOnly[0][3], { swarm: true });
      assert.equal(loaded.calls.bulk.length, 0);
    });

    describe('a Conductor older than the one running', () => {
      const REASON = 'Conductor not updated: 0.13.2 is not newer than 0.14.0';
      const refused = {
        'gluesync-conductor': {
          needsUpdate: false,
          id: 'gluesync-conductor',
          availableVersion: '0.13.2',
          refusal: REASON,
        },
      };
      const refusedItem = {
        id: 'gluesync-conductor',
        status: 'ERROR',
        message: REASON,
      };

      it('answers ERROR for the conductor alone and updates nothing', async () => {
        const loaded = swarm({ modules: refused });
        const reply = await run(loaded, {
          action: 'update',
          ids: ['gluesync-conductor'],
        });

        assert.equal(reply.statusCode, 200);
        assert.deepEqual(body(reply).data.containers, [refusedItem]);
        // An empty list would mean "update all"
        assert.equal(loaded.calls.bulk.length, 0);
        assert.equal(loaded.calls.conductorOnly.length, 0);
      });

      it('updates the other services of the request all the same', async () => {
        const loaded = swarm({
          modules: refused,
          bulk: {
            orderedIds: ['grafana'],
            results: [{ status: 'fulfilled', value: 'grafana updated' }],
          },
        });
        const reply = await run(loaded, {
          action: 'update',
          ids: ['gluesync-conductor', 'grafana'],
        });

        assert.deepEqual(loaded.calls.bulk[0][2], ['grafana']);
        assert.deepEqual(body(reply).data.containers, [
          { id: 'grafana', status: 'OK', message: 'grafana updated' },
          refusedItem,
        ]);
      });

      it('reports it for "update all" too, which carries on with the rest', async () => {
        const loaded = swarm({ modules: refused });
        const reply = await run(loaded, { action: 'update', ids: [] });

        assert.deepEqual(loaded.calls.bulk[0][2], []);
        assert.equal(loaded.calls.conductorOnly.length, 0);
        assert.deepEqual(body(reply).data.containers.at(-1), refusedItem);
      });

      it('says nothing about the conductor when only others are asked for', async () => {
        const loaded = swarm({ modules: refused });
        const reply = await run(loaded, { action: 'update', ids: ['grafana'] });

        assert.deepEqual(loaded.calls.bulk[0][2], ['grafana']);
        assert.ok(
          body(reply).data.containers.every(
            ({ id }: { id: string }) => id !== 'gluesync-conductor',
          ),
        );
      });

      // On compose checkModuleUpdate only refuses a downgrade nobody asked
      // for: that refusal is reported the same way
      it('is reported on compose too', async () => {
        const loaded = load({
          modules: refused,
          bulk: {
            orderedIds: ['grafana'],
            results: [{ status: 'fulfilled', value: 'grafana updated' }],
          },
        });
        const reply = await run(loaded, {
          action: 'update',
          ids: ['gluesync-conductor', 'grafana'],
        });

        assert.deepEqual(loaded.calls.bulk[0][2], ['grafana']);
        assert.deepEqual(body(reply).data.containers, [
          { id: 'grafana', status: 'OK', message: 'grafana updated' },
          refusedItem,
        ]);
      });
    });

    it('keeps the compose helpers on compose', async () => {
      const loaded = load({ modules: conductorOut });
      await run(loaded, { action: 'update', ids: [] });

      assert.deepEqual(loaded.calls.conductorOnly[0][3], { swarm: false });
    });

    it('recreates grafana through the Swarm API', async () => {
      const loaded = swarm({
        grafana: { applied: true, serviceId: 'grafana' },
      });
      await run(loaded, { action: 'update', ids: ['grafana'] });

      const [options] = loaded.calls.grafana[0] as [
        { swarm: { namespace: string } },
      ];
      assert.equal(options.swarm.namespace, 'gs');
    });

    it('does not ask the compose grafana helper for swarm options on compose', async () => {
      const loaded = load();
      await run(loaded, { action: 'update', ids: ['grafana'] });

      assert.deepEqual(loaded.calls.grafana[0], [undefined]);
    });

    it('refuses the migration to 2.x with SWARM_UNSUPPORTED', async () => {
      const loaded = swarm({
        modules: { 'gluesync-core-hub': ok('gluesync-core-hub') },
        needsMigration: true,
      });
      const reply = await run(loaded, { action: 'update', ids: [] });

      assert.equal(reply.statusCode, 501);
      assert.equal(body(reply).success, false);
      assert.equal(body(reply).diagnosis.code, 'SWARM_UNSUPPORTED');
      assert.deepEqual(body(reply).diagnosis.params, {
        feature: 'migration-to-v2',
      });
      assert.equal(loaded.calls.migration.length, 0);
      assert.equal(loaded.calls.bulk.length, 0);
    });
  });
});

describe('doContainersAction update: pipelines in maintenance mode', () => {
  const coreHubUpdate = (pipelines: unknown) => ({
    orderedIds: ['gluesync-core-hub', 'grafana'],
    results: [
      { status: 'fulfilled', value: 'Core Hub updated.' },
      { status: 'fulfilled', value: 'grafana updated.' },
    ] as PromiseSettledResult<unknown>[],
    pipelines,
  });

  it('hands the pipeline maintenance to the bulk update', async () => {
    const loaded = load();
    await run(loaded, { action: 'update', ids: [] });
    const options = loaded.calls.bulk[0][4] as Record<string, unknown>;
    assert.equal(options.pipelineMaintenance, 'pipeline maintenance');
  });

  it("passes the request's drainTimeoutSeconds to the pipeline maintenance", async () => {
    const loaded = load();
    await run(loaded, { action: 'update', ids: [], drainTimeoutSeconds: 90 });
    assert.deepEqual(loaded.calls.maintenanceOptions, [
      { drainTimeoutMs: 90_000 },
    ]);
  });

  it('keeps the configured drain timeout when the request names none', async () => {
    const loaded = load();
    await run(loaded, { action: 'update', ids: [] });
    assert.deepEqual(loaded.calls.maintenanceOptions, [
      { drainTimeoutMs: 300_000 },
    ]);
  });

  it('UPDATE_PIPELINE_MAINTENANCE=false leaves it out', async () => {
    const loaded = load({ pipelineMaintenance: false });
    await run(loaded, { action: 'update', ids: [] });
    const options = loaded.calls.bulk[0][4] as Record<string, unknown>;
    assert.equal('pipelineMaintenance' in options, false);
  });

  it("adds the paused and resumed pipelines to Core Hub's item, nothing else changes", async () => {
    const loaded = load({
      bulk: coreHubUpdate({
        service: 'gluesync-core-hub',
        paused: ['p1', 'p2'],
        resumed: ['p1', 'p2'],
        notResumed: [],
        alreadyInMaintenance: ['p9'],
      }),
    });

    const reply = await run(loaded, { action: 'update', ids: [] });

    assert.equal(reply.statusCode, 200);
    assert.deepEqual(body(reply).data.containers, [
      {
        id: 'gluesync-core-hub',
        status: 'OK',
        message: 'Core Hub updated.',
        pausedPipelines: ['p1', 'p2'],
        resumedPipelines: ['p1', 'p2'],
      },
      { id: 'grafana', status: 'OK', message: 'grafana updated.' },
    ]);
  });

  it('says which pipelines could not be resumed, and why none was paused', async () => {
    const loaded = load({
      bulk: coreHubUpdate({
        service: 'gluesync-core-hub',
        paused: ['p1'],
        resumed: [],
        notResumed: [{ id: 'p1', error: 'Core Hub answered 500' }],
        alreadyInMaintenance: [],
        notPausedReason: 'Core Hub has no pipeline API (answered 404)',
      }),
    });

    const reply = await run(loaded, { action: 'update', ids: [] });
    const [coreHub] = body(reply).data.containers;

    assert.equal(coreHub.status, 'OK');
    assert.match(coreHub.message, /^Core Hub updated\. /);
    assert.match(
      coreHub.message,
      /No pipeline was put in maintenance mode: Core Hub has no pipeline API/,
    );
    assert.match(coreHub.message, /p1 \(Core Hub answered 500\)/);
    assert.deepEqual(coreHub.resumedPipelines, []);
  });

  it('says the pipelines resume once the Conductor has restarted (Core Hub on Windows)', async () => {
    const loaded = load({
      bulk: coreHubUpdate({
        service: 'gluesync-core-hub',
        paused: ['p1', 'p2'],
        resumed: [],
        notResumed: [],
        alreadyInMaintenance: [],
        resumeAfterRestart: true,
      }),
    });

    const reply = await run(loaded, { action: 'update', ids: [] });
    const [coreHub] = body(reply).data.containers;

    assert.equal(
      coreHub.message,
      'Core Hub updated. Resumed once the Conductor has restarted: p1, p2.',
    );
    assert.deepEqual(coreHub.pausedPipelines, ['p1', 'p2']);
    assert.deepEqual(coreHub.resumedPipelines, []);
  });

  it('a refused drain answers with its status and details, and nothing is pruned', async () => {
    const loaded = load({
      bulkError: new UpdateRefusedByPipelinesError(
        409,
        'Update refused: the running pipelines did not enter maintenance mode in time',
        'Not drained within 300s: p2. No image was changed. Resumed: p1, p2.',
        { resumed: ['p1', 'p2'], notResumed: [] },
      ),
    });
    const pruned: unknown[] = [];

    const reply = await run(
      loaded,
      { action: 'update', ids: [] },
      {
        pruneImages: async (o: unknown) => pruned.push(o),
        listImages: async (o: unknown) => pruned.push(o),
      },
    );

    assert.equal(reply.statusCode, 409);
    assert.deepEqual(body(reply), {
      success: false,
      error:
        'Update refused: the running pipelines did not enter maintenance mode in time',
      details:
        'Not drained within 300s: p2. No image was changed. Resumed: p1, p2.',
    });
    assert.deepEqual(pruned, []);
  });

  it('a Core Hub that does not answer refuses the update with 503', async () => {
    const loaded = load({
      bulkError: new UpdateRefusedByPipelinesError(
        503,
        'Update refused: Core Hub did not answer',
        'listing the pipelines: Core Hub unreachable (ECONNREFUSED). Within 300s (UPDATE_MAINTENANCE_DRAIN_TIMEOUT_SECONDS) no pipeline could be put in maintenance mode, so none was paused and no image was changed. If Core Hub is down, update it with UPDATE_PIPELINE_MAINTENANCE=false set on the Conductor.',
        { resumed: [], notResumed: [] },
      ),
    });

    const reply = await run(loaded, { action: 'update', ids: [] });

    assert.equal(reply.statusCode, 503);
    assert.equal(body(reply).error, 'Update refused: Core Hub did not answer');
    assert.match(body(reply).details, /UPDATE_PIPELINE_MAINTENANCE=false/);
  });

  it('a Core Hub error while pausing answers 502', async () => {
    const loaded = load({
      bulkError: new UpdateRefusedByPipelinesError(
        502,
        'Update refused: could not read the pipelines from Core Hub',
        'listing the pipelines: Core Hub answered 401. No pipeline was paused and no image was changed.',
        { resumed: [], notResumed: [] },
      ),
    });

    const reply = await run(loaded, { action: 'update', ids: [] });

    assert.equal(reply.statusCode, 502);
    assert.match(body(reply).details, /answered 401/);
  });

  it('a Conductor self-update never pauses the pipelines', async () => {
    const loaded = load({
      modules: {
        'gluesync-conductor': {
          needsUpdate: true,
          id: 'gluesync-conductor',
          availableVersion: '9.9.9',
        },
      },
    });

    await run(loaded, { action: 'update', ids: [] });

    assert.equal(loaded.calls.conductorOnly.length, 1);
    assert.equal(loaded.calls.bulk.length, 0);
  });
});
