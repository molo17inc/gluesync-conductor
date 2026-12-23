/* eslint-disable functional/immutable-data, functional/no-let, no-param-reassign -- temp files and a recorder for the test */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';

import { makeComposeSandbox } from '../../testing/composeSandbox';
import loadWithStubs from '../../testing/loadWithStubs';
import {
  CERTS_YML,
  KIT_TRAEFIK,
  LEGACY_PROXY_LABELS,
  LEGACY_TRAEFIK,
  kitComposeText,
} from '../../testing/proxyErrorPagesFixtures';
import realSafeWriteFile from '../file/safeWriteFile/safeWriteFile';
import { targetLabels } from './errorPagesWiring';
import { CONTROL_OPERATION_FILE } from '../controlOperation/controlOperation';
import type { HealProxyErrorPages } from './healProxyErrorPages.model';

const here = (p: string): string => path.resolve(__dirname, p);

const CAPABLE = 'molo17/traefik:3.7.16.3';
const OLD = 'molo17/traefik:3.6.2';
const TYPE = 'com.molo17.conductor.type=third-party';

type Subject = Readonly<{
  default: HealProxyErrorPages;
}>;

type Recorder = {
  commands: string[][];
  writes: string[];
  logs: string[];
  mode: 'compose' | 'swarm' | undefined;
  failRecreate: boolean;
  /** Only the first recreate fails (the one after the writes). */
  failFirstRecreate: boolean;
  failComposeWrite: boolean;
  /** At the failed recreate, Gluesync Control holds the install and has written this compose file */
  controlCompose: string | undefined;
  /** ... and this traefik.yml, as its rollback does */
  controlTraefik: string | undefined;
  /** Gluesync Control takes the install, and puts back its own traefik.yml, when the heal writes the compose file */
  controlAtComposeWrite: string | undefined;
  /** Running reverse-proxy containers Docker lists: none, or one with these labels; 'error' makes the call throw. */
  container: Record<string, string> | 'error' | undefined;
  recreateAttempts: number;
};

const load = (recorder: Recorder): Subject =>
  loadWithStubs<Subject>(here('./healProxyErrorPages'), {
    'docker-compose': { upAll: 'upAll' },
    [here('../dockerode/createActions/createActions')]: {
      runCmd: async (
        command: string,
        id: string,
        file: string,
        extra: ReadonlyArray<string>,
      ) => {
        recorder.recreateAttempts += 1;
        if (
          recorder.failRecreate ||
          (recorder.failFirstRecreate && recorder.recreateAttempts === 1)
        ) {
          const compose = process.env.DKR_COMPOSE_FILE;
          if (recorder.controlCompose !== undefined && compose) {
            writeFileSync(
              path.join(path.dirname(compose), CONTROL_OPERATION_FILE),
              JSON.stringify({
                operation: 'update',
                heartbeatAt: new Date().toISOString(),
              }),
            );
            writeFileSync(compose, recorder.controlCompose);
            if (recorder.controlTraefik !== undefined) {
              writeFileSync(
                path.join(path.dirname(compose), 'proxy', 'traefik.yml'),
                recorder.controlTraefik,
              );
            }
          }
          throw new Error('compose exploded');
        }
        recorder.commands.push([command, id, file, ...extra]);
        return '';
      },
    },
    [here('../orchestrator/getOrchestrator/getOrchestrator')]: {
      getDecidedOrchestrator: async () =>
        recorder.mode ? { mode: recorder.mode } : undefined,
    },
    [here('../../utils/docker/getDocker')]: {
      getDocker: () => ({
        listContainers: async () => {
          if (recorder.container === 'error') {
            throw new Error('docker is gone');
          }
          return recorder.container ? [{ Labels: recorder.container }] : [];
        },
      }),
    },
    // only the failure test replaces the compose write: the real one reads DKR_COMPOSE_FILE when it loads
    ...(recorder.failComposeWrite
      ? {
          [here('../composeFile/writeComposeFile/writeComposeFile')]: {
            default: async () => {
              const compose = process.env.DKR_COMPOSE_FILE;
              if (recorder.controlAtComposeWrite !== undefined && compose) {
                writeFileSync(
                  path.join(path.dirname(compose), 'proxy', 'traefik.yml'),
                  recorder.controlAtComposeWrite,
                );
              }
              throw new Error('disk said no');
            },
          },
        }
      : {}),
    [here('../file/safeWriteFile/safeWriteFile')]: {
      default: async (
        file: string,
        content: string | Buffer,
        options: object,
      ) => {
        recorder.writes.push(file);
        await realSafeWriteFile(file, content, options);
      },
    },
    [here('../../utils/logger')]: {
      getLogger: () => {
        const log =
          (level: string) =>
          (...args: unknown[]) =>
            recorder.logs.push(`${level} ${String(args[args.length - 1])}`);

        return {
          info: log('info'),
          warn: log('warn'),
          error: log('error'),
          debug: log('debug'),
        };
      },
    },
  });

describe('healProxyErrorPages', () => {
  // One sandbox: the compose helpers read DKR_COMPOSE_FILE when they load
  const sandbox = makeComposeSandbox();
  const saved = process.env.IS_WINDOWS;
  let recorder: Recorder;
  let subject: Subject;
  let traefik: string;
  let certs: string;

  const composeText = (image: string, labels: ReadonlyArray<string> = []) =>
    kitComposeText(image, labels).replaceAll(
      '/PROXY_DIR',
      path.dirname(traefik),
    );

  const setUp = (
    image: string,
    traefikText = KIT_TRAEFIK,
    labels: ReadonlyArray<string> = [],
  ) => {
    writeFileSync(traefik, traefikText);
    sandbox.setCompose(composeText(image, labels));
  };

  beforeEach(() => {
    rmSync(path.join(sandbox.dir, '.conductor'), {
      recursive: true,
      force: true,
    });
    const proxyDir = path.join(sandbox.dir, 'proxy');
    mkdirSync(proxyDir, { recursive: true });
    traefik = path.join(proxyDir, 'traefik.yml');
    certs = path.join(proxyDir, 'certs.yml');
    writeFileSync(certs, CERTS_YML);
    recorder = {
      commands: [],
      writes: [],
      logs: [],
      mode: 'compose',
      failRecreate: false,
      failFirstRecreate: false,
      failComposeWrite: false,
      controlCompose: undefined,
      controlTraefik: undefined,
      controlAtComposeWrite: undefined,
      container: undefined,
      recreateAttempts: 0,
    };
    delete process.env.IS_WINDOWS;
    subject = load(recorder);
  });

  after(() => sandbox.restore());

  afterEach(() => {
    if (saved === undefined) {
      delete process.env.IS_WINDOWS;
    } else {
      process.env.IS_WINDOWS = saved;
    }
  });

  const backups = (): string[] => {
    const dir = path.join(sandbox.dir, '.conductor', 'proxy-backup');
    return existsSync(dir) ? readdirSync(dir) : [];
  };

  it('adds the wiring to a kit whose image can serve it, backs up first and recreates the proxy once', async () => {
    setUp(CAPABLE);
    const composeBefore = sandbox.read(sandbox.compose);
    const inode = statSync(traefik).ino;
    const certsStat = statSync(certs);

    const outcome = await subject.default({ reason: 'startup' });

    assert.equal(outcome.action, 'add');
    assert.equal(outcome.recreated, 'reverse-proxy');

    // backup of both files, as they were
    const [stamp] = backups();
    assert.match(stamp, /^\d{8}T\d{6}Z$/);
    const dir = path.join(sandbox.dir, '.conductor', 'proxy-backup', stamp);
    assert.equal(
      readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8'),
      composeBefore,
    );
    assert.equal(
      readFileSync(path.join(dir, 'traefik.yml'), 'utf8'),
      KIT_TRAEFIK,
    );
    assert.deepEqual(readdirSync(dir).sort(), [
      'docker-compose.yml',
      'traefik.yml',
    ]);

    // traefik.yml: written in place (same inode), only ours added
    assert.equal(statSync(traefik).ino, inode);
    assert.match(sandbox.read(traefik), /- gluesync-pages@docker/);
    assert.match(
      sandbox.read(traefik),
      /moduleName: github\.com\/molo17\/gluesyncerrorpages/,
    );
    assert.match(sandbox.read(traefik), /^# api:$/m);

    // compose: the labels are appended, comments and the rest stay
    const composeAfter = sandbox.read(sandbox.compose);
    assert.match(composeAfter, /^# kit header: keep me$/m);
    assert.match(composeAfter, /# core hub router/);
    assert.match(composeAfter, /# the proxy is third-party/);
    assert.match(
      composeAfter,
      /- traefik\.http\.middlewares\.gluesync-pages\.plugin\.gluesyncerrorpages\.mode=wrap/,
    );
    assert.match(
      composeAfter,
      /- traefik\.http\.routers\.gluesync-unavailable\.middlewares=gluesync-unavailable@docker/,
    );
    assert.match(composeAfter, /image: molo17\/traefik:3\.7\.16\.3/);

    // certs.yml: never written, never touched
    assert.ok(!recorder.writes.includes(certs));
    assert.equal(readFileSync(certs, 'utf8'), CERTS_YML);
    assert.equal(statSync(certs).mtimeMs, certsStat.mtimeMs);
    assert.equal(statSync(certs).ino, certsStat.ino);

    // only traefik.yml went through safeWriteFile here (compose has its own writer)
    assert.deepEqual(recorder.writes, [traefik]);
    assert.deepEqual(recorder.commands, [
      [
        'upAll',
        'reverse-proxy',
        sandbox.compose,
        '--no-deps',
        '--force-recreate',
      ],
    ]);
  });

  it('does nothing the second time: no backup, no write, no recreate', async () => {
    setUp(CAPABLE);
    await subject.default({ reason: 'startup' });
    const compose = sandbox.read(sandbox.compose);
    const conf = sandbox.read(traefik);

    const again = await subject.default({ reason: 'event' });

    assert.equal(again.action, 'none');
    assert.equal(again.recreated, undefined);
    assert.equal(backups().length, 1);
    assert.equal(recorder.commands.length, 1);
    assert.equal(recorder.writes.length, 1);
    assert.equal(sandbox.read(sandbox.compose), compose);
    assert.equal(sandbox.read(traefik), conf);
  });

  it('cannot oscillate: after its own recreate (either direction) every further run plans none and recreates nothing', async () => {
    setUp(CAPABLE);

    assert.equal((await subject.default({ reason: 'startup' })).action, 'add');
    // the start event of the proxy the heal just recreated comes back to the heal, again and again
    assert.equal((await subject.default({ reason: 'event' })).action, 'none');
    assert.equal((await subject.default({ reason: 'event' })).action, 'none');
    assert.equal((await subject.default({ reason: 'update' })).action, 'none');
    assert.equal(recorder.commands.length, 1);

    // the downgrade half: the wiring goes, and the heal then leaves the old tag alone
    sandbox.setCompose(sandbox.read(sandbox.compose).replace(CAPABLE, OLD));
    assert.equal((await subject.default({ reason: 'event' })).action, 'remove');
    assert.equal((await subject.default({ reason: 'event' })).action, 'none');
    assert.equal((await subject.default({ reason: 'event' })).action, 'none');
    assert.equal((await subject.default({ reason: 'update' })).action, 'none');
    assert.equal(recorder.commands.length, 2);
  });

  it('removes it again when the image goes back to one that cannot serve it, restoring both files byte for byte', async () => {
    setUp(CAPABLE);
    const originalCompose = composeText(OLD);
    await subject.default({ reason: 'startup' });

    // the customer (or a downgrade) puts the old image back
    sandbox.setCompose(sandbox.read(sandbox.compose).replace(CAPABLE, OLD));
    const outcome = await subject.default({ reason: 'event' });

    assert.equal(outcome.action, 'remove');
    assert.equal(sandbox.read(traefik), KIT_TRAEFIK);
    assert.equal(sandbox.read(sandbox.compose), originalCompose);
    assert.equal(recorder.commands.length, 2);
    assert.equal(readFileSync(certs, 'utf8'), CERTS_YML);
  });

  it('leaves the customer settings, ACME resolver and log level alone', async () => {
    const customer = `# mine\nentryPoints:\n  web:\n    address: ":80"\n  websecure:\n    address: ":443"\n    http:\n      tls:\n        certResolver: le\n      middlewares:\n        - sec@file\ncertificatesResolvers:\n  le:\n    acme:\n      email: a@b.c\nlog:\n  level: DEBUG # keep\n`;
    setUp(CAPABLE, customer);

    await subject.default({ reason: 'startup' });
    const added = sandbox.read(traefik);

    assert.match(added, /^# mine$/m);
    assert.match(added, /certResolver: le/);
    assert.match(added, /email: a@b\.c/);
    assert.match(added, /level: DEBUG # keep/);
    assert.match(added, /- sec@file\n {8}- gluesync-pages@docker/);

    sandbox.setCompose(sandbox.read(sandbox.compose).replace(CAPABLE, OLD));
    await subject.default({ reason: 'event' });
    assert.equal(sandbox.read(traefik), customer);
  });

  it('keeps a v0.0.286 kit as it is on an image that serves it: nothing written, nothing recreated', async () => {
    setUp(CAPABLE, LEGACY_TRAEFIK, LEGACY_PROXY_LABELS);
    sandbox.setCompose(
      sandbox
        .read(sandbox.compose)
        .replace(
          '      - com.molo17.conductor.type=core-hub\n',
          '      - com.molo17.conductor.type=core-hub\n      - traefik.http.routers.corehub.priority=2\n      - traefik.http.routers.corehub-html.rule=(PathPrefix(`/`)) && HeaderRegexp(`Accept`, `text/html`)\n      - traefik.http.routers.corehub-html.priority=3\n      - traefik.http.routers.corehub-html.entrypoints=websecure\n      - traefik.http.routers.corehub-html.tls=true\n      - traefik.http.routers.corehub-html.service=corehub\n      - traefik.http.routers.corehub-html.middlewares=gluesync-errors@docker\n',
        ),
    );
    const compose = sandbox.read(sandbox.compose);

    const outcome = await subject.default({ reason: 'update' });

    assert.equal(outcome.action, 'none');
    assert.equal(
      outcome.reason,
      'v0.0.286 wiring kept: the image still serves it',
    );
    assert.equal(sandbox.read(sandbox.compose), compose);
    assert.equal(sandbox.read(traefik), LEGACY_TRAEFIK);
    assert.deepEqual(recorder.commands, []);
    assert.deepEqual(recorder.writes, []);
    assert.deepEqual(backups(), []);
  });

  it('ignores the opt-out label on a v0.0.286 kit whose image serves it, and warns', async () => {
    setUp(CAPABLE, LEGACY_TRAEFIK, [
      ...LEGACY_PROXY_LABELS,
      'com.molo17.conductor.error-pages=false',
    ]);
    const compose = sandbox.read(sandbox.compose);

    const outcome = await subject.default({ reason: 'startup' });

    assert.equal(outcome.action, 'skip');
    assert.match(outcome.reason, /^opt-out ignored for v0\.0\.286 wiring/);
    assert.ok(recorder.logs.some(l => l.startsWith('warn ')));
    assert.equal(sandbox.read(sandbox.compose), compose);
    assert.equal(sandbox.read(traefik), LEGACY_TRAEFIK);
    assert.deepEqual(recorder.commands, []);
    assert.deepEqual(recorder.writes, []);
  });

  it('leaves everything as it is when a label of ours was customised', async () => {
    setUp(CAPABLE, KIT_TRAEFIK, [
      'traefik.http.middlewares.gluesync-pages.plugin.gluesyncerrorpages.root=/srv/pages',
    ]);
    const compose = sandbox.read(sandbox.compose);

    const outcome = await subject.default({ reason: 'startup' });

    assert.equal(outcome.action, 'skip');
    assert.equal(sandbox.read(sandbox.compose), compose);
    assert.equal(sandbox.read(traefik), KIT_TRAEFIK);
    assert.deepEqual(backups(), []);
    assert.deepEqual(recorder.commands, []);
    assert.ok(recorder.logs.some(l => l.includes('left as it is')));
  });

  it('honours the opt-out label', async () => {
    setUp(CAPABLE, KIT_TRAEFIK, ['com.molo17.conductor.error-pages=false']);

    assert.equal((await subject.default({ reason: 'startup' })).action, 'none');
    assert.deepEqual(recorder.commands, []);
    assert.equal(sandbox.read(traefik), KIT_TRAEFIK);
  });

  it('skips in swarm mode, when Docker is not known yet and without traefik.yml', async () => {
    setUp(CAPABLE);
    recorder.mode = 'swarm';
    assert.equal((await subject.default({ reason: 'startup' })).action, 'skip');
    recorder.mode = undefined;
    assert.equal((await subject.default({ reason: 'startup' })).action, 'skip');
    recorder.mode = 'compose';
    writeFileSync(traefik, KIT_TRAEFIK);
    sandbox.setCompose(
      composeText(CAPABLE).replaceAll(path.dirname(traefik), '/nowhere'),
    );
    assert.equal((await subject.default({ reason: 'startup' })).action, 'skip');
    assert.deepEqual(recorder.commands, []);
    assert.deepEqual(backups(), []);
  });

  it('skips a traefik.yml without websecure and an interpolated tag', async () => {
    setUp(CAPABLE, 'entryPoints:\n  web:\n    address: ":80"\n');
    assert.equal((await subject.default({ reason: 'startup' })).action, 'skip');
    setUp(`molo17/traefik:\${TRAEFIK_TAG}`);
    assert.equal((await subject.default({ reason: 'startup' })).action, 'skip');
    assert.deepEqual(recorder.commands, []);
  });

  it('never throws: a failed recreate puts both files back byte for byte and recreates once more', async () => {
    setUp(CAPABLE);
    const composeBefore = readFileSync(sandbox.compose);
    const inode = statSync(traefik).ino;
    recorder.failFirstRecreate = true;

    const outcome = await subject.default({ reason: 'startup' });

    assert.equal(outcome.action, 'skip');
    assert.equal(readFileSync(traefik, 'utf8'), KIT_TRAEFIK);
    assert.ok(readFileSync(sandbox.compose).equals(composeBefore));
    assert.equal(statSync(traefik).ino, inode);
    // the first (failed) attempt after the writes, then one against the restored files
    assert.equal(recorder.recreateAttempts, 2);
    assert.equal(recorder.commands.length, 1);
    assert.ok(recorder.logs.some(l => l.startsWith('error')));
    const [stamp] = backups();
    assert.ok(
      recorder.logs.some(l =>
        l.endsWith(
          `[proxy-error-pages] recreate failed, files restored from ${path.join(sandbox.dir, '.conductor', 'proxy-backup', stamp)}`,
        ),
      ),
    );
  });

  it('never throws when the second recreate fails too: the files are back as before the heal', async () => {
    setUp(CAPABLE);
    const composeBefore = readFileSync(sandbox.compose);
    recorder.failRecreate = true;

    const outcome = await subject.default({ reason: 'startup' });

    assert.equal(outcome.action, 'skip');
    assert.equal(recorder.recreateAttempts, 2);
    assert.equal(readFileSync(traefik, 'utf8'), KIT_TRAEFIK);
    assert.ok(readFileSync(sandbox.compose).equals(composeBefore));
    assert.ok(recorder.logs.some(l => l.startsWith('error')));
  });

  it('leaves the compose file to Gluesync Control when it took the install during the failed recreate, and keeps the traefik.yml it wrote while that compose file carries its labels', async () => {
    setUp(CAPABLE);
    const wired = Object.entries(targetLabels(false)).map(
      ([key, value]) => `${key}=${value}`,
    );
    // Control's update keeps the labels it found and changes an image
    const controls = `${composeText('molo17/traefik:3.7.16.4', wired)}# written by Gluesync Control\n`;
    recorder.failFirstRecreate = true;
    recorder.controlCompose = controls;

    try {
      const outcome = await subject.default({ reason: 'startup' });

      assert.equal(outcome.action, 'skip');
      assert.ok(
        outcome.action === 'skip' &&
          !/files restored/.test(outcome.reason) &&
          /Gluesync Control/.test(outcome.reason),
        JSON.stringify(outcome),
      );
      // the pair stays as the heal wrote it: a traefik.yml put back under a compose file that still
      // carries the heal's labels would answer 404 on every route
      assert.notEqual(readFileSync(traefik, 'utf8'), KIT_TRAEFIK);
      assert.equal(readFileSync(sandbox.compose, 'utf8'), controls);
      assert.equal(recorder.recreateAttempts, 1);
      assert.ok(
        recorder.logs.some(l => l.includes('Gluesync Control is running')),
        recorder.logs.join('\n'),
      );
    } finally {
      rmSync(path.join(sandbox.dir, CONTROL_OPERATION_FILE), { force: true });
    }
  });

  it('puts its traefik.yml back when the compose file of Gluesync Control does not carry its labels: a middleware no container defines would answer 404 on every route', async () => {
    setUp(CAPABLE);
    const controls = `${readFileSync(sandbox.compose, 'utf8')}# written by Gluesync Control\n`;
    recorder.failFirstRecreate = true;
    recorder.controlCompose = controls;

    try {
      const outcome = await subject.default({ reason: 'startup' });

      assert.equal(outcome.action, 'skip');
      assert.match(outcome.reason, /Gluesync Control/);
      assert.equal(readFileSync(traefik, 'utf8'), KIT_TRAEFIK);
      assert.equal(readFileSync(sandbox.compose, 'utf8'), controls);
      assert.equal(recorder.recreateAttempts, 1);
    } finally {
      rmSync(path.join(sandbox.dir, CONTROL_OPERATION_FILE), { force: true });
    }
  });

  it('does not write traefik.yml over the one a rollback of Gluesync Control put back', async () => {
    setUp(CAPABLE);
    const controls = `${readFileSync(sandbox.compose, 'utf8')}# written by Gluesync Control\n`;
    const controlsTraefik = `${KIT_TRAEFIK}# from the backup of Gluesync Control\n`;
    recorder.failFirstRecreate = true;
    recorder.controlCompose = controls;
    recorder.controlTraefik = controlsTraefik;

    try {
      await subject.default({ reason: 'startup' });

      assert.equal(readFileSync(traefik, 'utf8'), controlsTraefik);
      assert.equal(readFileSync(sandbox.compose, 'utf8'), controls);
    } finally {
      rmSync(path.join(sandbox.dir, CONTROL_OPERATION_FILE), { force: true });
    }
  });

  it('does not write traefik.yml over the one Gluesync Control put back while the compose write was refused', async () => {
    setUp(CAPABLE);
    const controlsTraefik = `${KIT_TRAEFIK}# from the backup of Gluesync Control\n`;
    recorder.failComposeWrite = true;
    recorder.controlAtComposeWrite = controlsTraefik;
    subject = load(recorder);

    await subject.default({ reason: 'startup' });

    assert.equal(readFileSync(traefik, 'utf8'), controlsTraefik);
  });

  it('writes neither file while Gluesync Control holds the install', async () => {
    setUp(CAPABLE);
    const before = readFileSync(sandbox.compose, 'utf8');
    const marker = path.join(sandbox.dir, CONTROL_OPERATION_FILE);
    writeFileSync(
      marker,
      JSON.stringify({
        operation: 'rollback',
        heartbeatAt: new Date().toISOString(),
      }),
    );

    try {
      await subject.default({ reason: 'startup' });

      assert.ok(!recorder.writes.includes(traefik));
      assert.equal(readFileSync(traefik, 'utf8'), KIT_TRAEFIK);
      assert.equal(readFileSync(sandbox.compose, 'utf8'), before);
      assert.equal(recorder.recreateAttempts, 0);
    } finally {
      rmSync(marker, { force: true });
    }
  });

  it('puts the compose file back before traefik.yml when Gluesync Control does not hold the install', async () => {
    setUp(CAPABLE);
    recorder.failFirstRecreate = true;

    await subject.default({ reason: 'startup' });

    const lastOf = (file: string): number => recorder.writes.lastIndexOf(file);
    assert.equal(readFileSync(traefik, 'utf8'), KIT_TRAEFIK);
    assert.ok(
      lastOf(sandbox.compose) < lastOf(traefik),
      recorder.writes.join('\n'),
    );
  });

  it('leaves a heal that changed only traefik.yml to Gluesync Control too: nothing put back, nothing recreated again', async () => {
    const wired = Object.entries(targetLabels(false)).map(
      ([key, value]) => `${key}=${value}`,
    );
    setUp(CAPABLE, KIT_TRAEFIK, wired);
    const composeBefore = readFileSync(sandbox.compose, 'utf8');
    const controls = `${composeBefore}# written by Gluesync Control\n`;
    recorder.failFirstRecreate = true;
    recorder.controlCompose = controls;

    try {
      const outcome = await subject.default({ reason: 'startup' });

      const [stamp] = backups();
      const dir = path.join(sandbox.dir, '.conductor', 'proxy-backup', stamp);
      // the heal wrote traefik.yml only: its compose file is the one it found
      assert.equal(
        readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8'),
        composeBefore,
      );
      assert.equal(recorder.recreateAttempts, 1);
      assert.notEqual(readFileSync(traefik, 'utf8'), KIT_TRAEFIK);
      assert.equal(readFileSync(sandbox.compose, 'utf8'), controls);
      assert.ok(
        outcome.action === 'skip' && /Gluesync Control/.test(outcome.reason),
        JSON.stringify(outcome),
      );
    } finally {
      rmSync(path.join(sandbox.dir, CONTROL_OPERATION_FILE), { force: true });
    }
  });

  describe('before an update recreates the proxy (recreate: false)', () => {
    it('writes the wiring of the new image and recreates nothing; the heal after the recreate has nothing left to do', async () => {
      setUp(CAPABLE);

      const outcome = await subject.default({
        reason: 'update',
        recreate: false,
      });

      assert.equal(outcome.action, 'add');
      assert.equal(outcome.recreated, undefined);
      assert.ok(outcome.backupDir);
      assert.deepEqual(recorder.commands, []);
      assert.match(sandbox.read(traefik), /- gluesync-pages@docker/);
      assert.match(
        sandbox.read(sandbox.compose),
        /gluesyncerrorpages\.mode=wrap/,
      );

      // The update's own `up` created the proxy from these files
      recorder.container = { ...targetLabels(false) };
      const after = await subject.default({ reason: 'update' });

      assert.equal(after.action, 'none');
      assert.equal(after.recreated, undefined);
      assert.deepEqual(recorder.commands, []);
    });

    it('removes the wiring for an image that cannot serve it, without recreating', async () => {
      setUp(CAPABLE);
      await subject.default({ reason: 'startup' });
      recorder.commands.length = 0;
      sandbox.setCompose(sandbox.read(sandbox.compose).replace(CAPABLE, OLD));

      const outcome = await subject.default({
        reason: 'update',
        recreate: false,
      });

      assert.equal(outcome.action, 'remove');
      assert.equal(outcome.recreated, undefined);
      assert.deepEqual(recorder.commands, []);
      assert.doesNotMatch(sandbox.read(traefik), /gluesync-pages@docker/);
    });

    it('does not recreate for drift: the update recreates the proxy anyway', async () => {
      setUp(CAPABLE);
      await subject.default({ reason: 'startup' });
      recorder.commands.length = 0;
      recorder.container = { 'traefik.enable': 'true' };

      const outcome = await subject.default({
        reason: 'update',
        recreate: false,
      });

      assert.equal(outcome.action, 'none');
      assert.deepEqual(recorder.commands, []);
    });
  });

  describe('running proxy against the compose file', () => {
    const settle = async (): Promise<void> => {
      setUp(CAPABLE);
      await subject.default({ reason: 'startup' });
      recorder.commands.length = 0;
      recorder.writes.length = 0;
    };

    it('recreates the proxy, writing nothing, when the files have the wiring and the running container does not', async () => {
      await settle();
      const compose = sandbox.read(sandbox.compose);
      const conf = sandbox.read(traefik);
      const stamps = backups().length;
      recorder.container = { 'traefik.enable': 'true' };

      const outcome = await subject.default({ reason: 'event' });

      assert.equal(outcome.action, 'recreate');
      assert.equal(outcome.recreated, 'reverse-proxy');
      assert.equal(recorder.commands.length, 1);
      assert.deepEqual(recorder.writes, []);
      assert.equal(backups().length, stamps);
      assert.equal(sandbox.read(sandbox.compose), compose);
      assert.equal(sandbox.read(traefik), conf);
      assert.ok(
        recorder.logs.some(l =>
          l.endsWith(
            '[proxy-error-pages] recreate: running reverse-proxy does not have the wiring of the compose file',
          ),
        ),
      );
    });

    it('does nothing when the running container has every label of the wiring', async () => {
      await settle();
      recorder.container = { ...targetLabels(false), 'other.label': 'x' };

      const outcome = await subject.default({ reason: 'event' });

      assert.equal(outcome.action, 'none');
      assert.deepEqual(recorder.commands, []);
    });

    it('does not recreate in a loop when the container still lacks the labels afterwards', async () => {
      await settle();
      recorder.container = {};

      assert.equal(
        (await subject.default({ reason: 'event' })).action,
        'recreate',
      );
      assert.equal((await subject.default({ reason: 'event' })).action, 'none');
      assert.equal(recorder.commands.length, 1);
    });

    it('does not recreate when the container cannot be inspected', async () => {
      await settle();

      recorder.container = 'error';
      assert.equal((await subject.default({ reason: 'event' })).action, 'none');

      recorder.container = undefined; // not found, not running
      assert.equal((await subject.default({ reason: 'event' })).action, 'none');
      assert.deepEqual(recorder.commands, []);
    });

    it('leaves a container that carries our labels alone when the files have no wiring', async () => {
      setUp(OLD);
      recorder.container = targetLabels(false);

      const outcome = await subject.default({ reason: 'event' });

      assert.equal(outcome.action, 'none');
      assert.deepEqual(recorder.commands, []);
      assert.deepEqual(recorder.writes, []);
    });
  });

  it('puts the traefik.yml back when the compose file cannot be written', async () => {
    setUp(CAPABLE);
    // a stubbed write failure: file modes do not stop root, which runs CI
    recorder.failComposeWrite = true;
    subject = load(recorder);

    const outcome = await subject.default({ reason: 'startup' });

    assert.equal(outcome.action, 'skip');
    assert.equal(sandbox.read(traefik), KIT_TRAEFIK);
    assert.deepEqual(recorder.commands, []);
  });

  it('runs one at a time: two triggers at once recreate the proxy once', async () => {
    setUp(CAPABLE);

    const [a, b] = await Promise.all([
      subject.default({ reason: 'startup' }),
      subject.default({ reason: 'event' }),
    ]);

    assert.deepEqual([a.action, b.action].sort(), ['add', 'none']);
    assert.equal(recorder.commands.length, 1);
  });

  it('uses the Windows pages folder on Windows', async () => {
    process.env.IS_WINDOWS = 'true';
    setUp('molo17/traefik:3.7.16.3-win-nanoserver-ltsc2022');

    await subject.default({ reason: 'startup' });

    assert.ok(
      sandbox
        .read(sandbox.compose)
        .includes(String.raw`gluesyncerrorpages.root=C:\gluesync\error-pages`),
    );
  });

  it('keeps the TYPE label of the proxy', () => {
    assert.equal(TYPE, 'com.molo17.conductor.type=third-party');
  });
});
