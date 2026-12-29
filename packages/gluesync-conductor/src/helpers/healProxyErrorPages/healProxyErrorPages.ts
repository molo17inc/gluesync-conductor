import { upAll } from 'docker-compose';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { LabelPrefix } from '../../models/composeFile.model';
import { getDocker } from '../../utils/docker/getDocker';
import { getLogger } from '../../utils/logger';
import {
  assertNoControlOperation,
  LEFT_TO_CONTROL_OUTCOME,
  leftToControl,
  restoreUnlessControlHolds,
} from '../controlOperation/controlOperation';
import alignWithControlCompose from '../alignWithControlCompose/alignWithControlCompose';
import composeCarriesChange from '../composeFile/composeCarriesChange/composeCarriesChange';
import {
  composeFilePath,
  getBackupDir,
  refreshLastGoodFrom,
} from '../composeFile/composeBackup/composeBackup';
import { readComposeFile } from '../composeFile/readComposeFile/readComposeFile';
import writeComposeFile from '../composeFile/writeComposeFile/writeComposeFile';
import { runCmd } from '../dockerode/createActions/createActions';
import safeWriteFile from '../file/safeWriteFile/safeWriteFile';
import {
  findProxyServiceName,
  resolveTraefikConfPath,
} from '../healTraefikConf/healTraefikConf';
import { getDecidedOrchestrator } from '../orchestrator/getOrchestrator/getOrchestrator';
import applyProxyErrorPagesPlan from './applyProxyErrorPagesPlan';
import type {
  HealProxyErrorPages,
  HealProxyErrorPagesOutcome,
  ProxyErrorPagesPlan,
} from './healProxyErrorPages.model';
import { targetLabels } from './errorPagesWiring';
import planProxyErrorPages, { WIRING_IN_PLACE } from './planProxyErrorPages';

const dkrComposeFile = process.env.DKR_COMPOSE_FILE || 'docker-compose.yml';

const LOG = '[proxy-error-pages]';
const BACKUP_SUBFOLDER = 'proxy-backup';

// A recreate for drift is tried once in a while, never in a loop: if the
// running proxy still lacks the labels after one, the cause is not a stale container.
const DRIFT_COOLDOWN_MS = 5 * 60_000;

const state = new Map<string, number | Promise<unknown>>([
  ['running', 0],
  ['queue', Promise.resolve()],
  ['lastDriftRecreate', 0],
]);

/** The two files a heal of the reverse-proxy reads and writes. */
export type ProxyHealFiles = Readonly<{
  traefikYamlText: string;
  composeJson: Record<string, any>;
}>;

/** True while a run (of any proxy heal) is waiting its turn or working. */
export const isHealing = (): boolean =>
  ((state.get('running') as number | undefined) ?? 0) > 0;

const skipped = (reason: string): HealProxyErrorPagesOutcome => ({
  action: 'skip',
  reason,
});

// 20261028T134501Z
const utcStamp = (now: Readonly<Date>): string =>
  now
    .toISOString()
    .replaceAll(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');

const backupFiles = async (traefikPath: string): Promise<string> => {
  const dir = join(
    await getBackupDir(),
    BACKUP_SUBFOLDER,
    utcStamp(new Date()),
  );

  await mkdir(dir, { recursive: true });
  await copyFile(composeFilePath(), join(dir, 'docker-compose.yml'));
  await copyFile(traefikPath, join(dir, 'traefik.yml'));

  return dir;
};

// In place: the proxy mounts traefik.yml as a file of its own, which keeps the
// inode it was mounted with. certs.yml is never opened.
const writeTraefik = (path: string, text: string): Promise<void> =>
  safeWriteFile(path, text, { mode: 'in-place' });

// traefik.yml as it was, unless it is no longer the one the heal wrote: a
// rollback of Gluesync Control puts its own copy back, which is not to be
// written over. False when it was left alone.
const putTraefikBack = async (
  path: string,
  before: ProxyHealFiles,
  after: ProxyHealFiles,
): Promise<boolean> => {
  if ((await readFile(path, 'utf8')) !== after.traefikYamlText) {
    return false;
  }

  await writeTraefik(path, before.traefikYamlText);
  return true;
};

// Only the file that changes is written. The static file goes first and is put
// back when the compose file then fails: never one ahead of the other.
const writeBoth = async (
  traefikPath: string,
  before: ProxyHealFiles,
  after: ProxyHealFiles,
): Promise<void> => {
  const staticChanged = after.traefikYamlText !== before.traefikYamlText;

  if (staticChanged) {
    // Control's rollback writes traefik.yml too
    assertNoControlOperation(basename(traefikPath));
    await writeTraefik(traefikPath, after.traefikYamlText);
  }

  if (isDeepStrictEqual(after.composeJson, before.composeJson)) {
    return;
  }

  try {
    await writeComposeFile(after.composeJson);
  } catch (error) {
    if (staticChanged) {
      await putTraefikBack(traefikPath, before, after).catch(() => undefined);
    }
    throw error;
  }
};

/**
 * Recreates one service from the compose file as it is on disk (`up --no-deps
 * --force-recreate`): no other service, no `down`, the volumes as they are.
 */
export const recreateService = async (service: string): Promise<void> => {
  await runCmd(upAll, service, dkrComposeFile, [
    '--no-deps',
    '--force-recreate',
  ]);
};

const recreateProxy = recreateService;

// Writes the files back as they were before the heal: the compose file byte
// for byte from the backup (writeComposeFile merges into the parsed document
// and may still reformat), its last-good copy, then traefik.yml in place. The
// compose file goes first: refused because Control holds the install, it leaves
// traefik.yml untouched for rollBack to match to the compose file on disk.
const restoreFiles = async (
  traefikPath: string,
  before: ProxyHealFiles,
  after: ProxyHealFiles,
  backupDir: string,
): Promise<void> => {
  const composeChanged = !isDeepStrictEqual(
    after.composeJson,
    before.composeJson,
  );

  const text = composeChanged
    ? await readFile(join(backupDir, 'docker-compose.yml'))
    : undefined;

  // Whatever the heal changed, and right before the write: the recreate that
  // follows would cut the proxy under Control's up
  assertNoControlOperation(basename(composeFilePath()));

  if (text) {
    await safeWriteFile(composeFilePath(), text);
    await refreshLastGoodFrom(composeFilePath());
  }

  if (after.traefikYamlText !== before.traefikYamlText) {
    await putTraefikBack(traefikPath, before, after);
  }
};

// The files are put back, then the proxy is recreated once more so the running
// container matches them: left with the new traefik.yml and an old container, a
// plain restart would load a middleware that no container defines (404 on every route).
const rollBack = async (
  log: string,
  proxy: string,
  traefikPath: string,
  before: ProxyHealFiles,
  after: ProxyHealFiles,
  backupDir: string,
  error: unknown,
): Promise<'restored' | 'left-to-control'> => {
  const logger = getLogger();

  logger.error({ error }, `${log} recreating ${proxy} failed`);
  const held = await restoreUnlessControlHolds(() =>
    restoreFiles(traefikPath, before, after, backupDir),
  );
  if (held) {
    logger.error({ backupDir, proxy }, `${log} ${leftToControl(held)}`);
    if (after.traefikYamlText !== before.traefikYamlText) {
      await alignWithControlCompose(
        { log, file: basename(traefikPath) },
        found =>
          composeCarriesChange({
            before: before.composeJson,
            after: after.composeJson,
            found,
          }),
        () => putTraefikBack(traefikPath, before, after),
      );
    }
    return 'left-to-control';
  }
  logger.error(
    { backupDir, proxy },
    `${log} recreate failed, files restored from ${backupDir}`,
  );

  try {
    await recreateProxy(proxy);
  } catch (error_) {
    logger.error(
      { error: error_ },
      `${log} recreating ${proxy} with the restored files failed too; the files are as before the heal, a plain restart is safe`,
    );
  }
  return 'restored';
};

/** Labels of the running container of a compose service; undefined when there is none or it cannot be read. */
export const runningServiceLabels = async (
  proxy: string,
): Promise<Readonly<Record<string, string>> | undefined> => {
  try {
    const [container] = await getDocker().listContainers({
      filters: {
        label: [`${LabelPrefix.COMPOSE}.service=${proxy}`],
        status: ['running'],
      },
    });

    return container?.Labels;
  } catch {
    return undefined;
  }
};

const lacksTargetLabels = (
  labels: Readonly<Record<string, string>>,
  isWindows: boolean,
): boolean =>
  Object.entries(targetLabels(isWindows)).some(
    ([key, value]) => labels[key] !== value,
  );

// The files carry the whole wiring; the container, created before them, may not.
const healDrift = async (
  proxy: string,
  isWindows: boolean,
  trigger: string,
): Promise<HealProxyErrorPagesOutcome> => {
  const logger = getLogger();
  const labels = await runningServiceLabels(proxy);
  const lastAt = (state.get('lastDriftRecreate') as number) ?? 0;

  if (!labels || !lacksTargetLabels(labels, isWindows)) {
    return { action: 'none', reason: WIRING_IN_PLACE };
  }

  if (Date.now() - lastAt < DRIFT_COOLDOWN_MS) {
    logger.warn(
      { trigger },
      `${LOG} running ${proxy} still lacks the wiring after a recreate, not trying again yet`,
    );
    return { action: 'none', reason: WIRING_IN_PLACE };
  }

  state.set('lastDriftRecreate', Date.now());
  logger.info(
    { trigger, proxy },
    `${LOG} recreate: running ${proxy} does not have the wiring of the compose file`,
  );
  await recreateProxy(proxy);
  logger.info({ proxy }, `${LOG} recreate done, ${proxy} recreated`);

  return {
    action: 'recreate',
    reason: 'running proxy does not have the wiring of the compose file',
    recreated: proxy,
  };
};

const logNothingToChange = (trigger: string, reason: string): void => {
  getLogger()[trigger === 'event' ? 'debug' : 'info'](
    { reason, trigger },
    `${LOG} nothing to change: ${reason}`,
  );
};

export type CommitProxyFilesOptions = Readonly<{
  /** Log prefix of the heal, `[proxy-error-pages]`. */
  log: string;
  action: string;
  reason: string;
  trigger: string;
  proxy: string;
  traefikPath: string;
  before: ProxyHealFiles;
  next: ProxyHealFiles;
  /** False when nothing the reverse-proxy reads changes: the files are written, no container is recreated. */
  recreate: boolean;
}>;

export type CommitProxyFilesResult = Readonly<{
  backupDir: string;
  /** The recreate failed: the files were put back as they were (see rollBack). */
  restored: boolean;
  /** The recreate failed while Gluesync Control held the install: the compose file was not put back (see rollBack). */
  leftToControl: boolean;
}>;

/**
 * Backs up both files, writes the ones that change and recreates the proxy
 * when asked; a failed recreate puts the files back (see rollBack). Shared by
 * the heals of the reverse-proxy, which run one at a time (see oneAtATime).
 */
export const commitProxyFiles = async ({
  log,
  action,
  reason,
  trigger,
  proxy,
  traefikPath,
  before,
  next,
  recreate,
}: CommitProxyFilesOptions): Promise<CommitProxyFilesResult> => {
  const logger = getLogger();
  const backupDir = await backupFiles(traefikPath);

  logger.info(
    { action, reason, trigger, backupDir },
    `${log} ${action}: ${reason}; backup in ${backupDir}`,
  );

  await writeBoth(traefikPath, before, next);

  if (!recreate) {
    logger.info({ action }, `${log} ${action} done, files written`);
    return { backupDir, restored: false, leftToControl: false };
  }

  try {
    await recreateProxy(proxy);
  } catch (error) {
    const rolledBack = await rollBack(
      log,
      proxy,
      traefikPath,
      before,
      next,
      backupDir,
      error,
    );
    return {
      backupDir,
      restored: rolledBack === 'restored',
      leftToControl: rolledBack === 'left-to-control',
    };
  }

  logger.info({ action, proxy }, `${log} ${action} done, ${proxy} recreated`);

  return { backupDir, restored: false, leftToControl: false };
};

const applyAndRecreate = async ({
  plan,
  proxy,
  traefikPath,
  trigger,
  before,
  next,
}: Readonly<{
  plan: ProxyErrorPagesPlan;
  proxy: string;
  traefikPath: string;
  trigger: string;
  before: ProxyHealFiles;
  next: ProxyHealFiles;
}>): Promise<HealProxyErrorPagesOutcome> => {
  const { backupDir, restored, leftToControl } = await commitProxyFiles({
    log: LOG,
    action: plan.action,
    reason: plan.reason,
    trigger,
    proxy,
    traefikPath,
    before,
    next,
    recreate: true,
  });

  if (leftToControl) {
    return skipped(LEFT_TO_CONTROL_OUTCOME);
  }

  return restored
    ? skipped('recreate failed, files restored')
    : { ...plan, recreated: proxy, backupDir };
};

const writeFilesOnly = async ({
  plan,
  proxy,
  traefikPath,
  trigger,
  before,
  next,
}: Readonly<{
  plan: ProxyErrorPagesPlan;
  proxy: string;
  traefikPath: string;
  trigger: string;
  before: ProxyHealFiles;
  next: ProxyHealFiles;
}>): Promise<HealProxyErrorPagesOutcome> => {
  if (
    plan.action === 'none' ||
    (next.traefikYamlText === before.traefikYamlText &&
      isDeepStrictEqual(next.composeJson, before.composeJson))
  ) {
    logNothingToChange(trigger, plan.reason);
    return { action: 'none', reason: plan.reason };
  }

  const { backupDir } = await commitProxyFiles({
    log: LOG,
    action: plan.action,
    reason: plan.reason,
    trigger,
    proxy,
    traefikPath,
    before,
    next,
    recreate: false,
  });

  return { ...plan, backupDir };
};

const run: HealProxyErrorPages = async ({ reason, recreate = true }) => {
  const logger = getLogger();
  const orchestrator = await getDecidedOrchestrator(getDocker());

  if (orchestrator?.mode !== 'compose') {
    return skipped(
      orchestrator ? 'not compose mode' : 'Docker mode not known yet',
    );
  }

  const compose = await readComposeFile({ raw: true });
  const proxy = findProxyServiceName(compose);

  if (!proxy) {
    return skipped('no reverse-proxy service');
  }

  const traefikPath = resolveTraefikConfPath(compose.services?.[proxy]);

  if (!traefikPath) {
    return skipped('traefik.yml not found');
  }

  const traefikYamlText = await readFile(traefikPath, 'utf8');
  const isWindows = process.env.IS_WINDOWS?.toLowerCase() === 'true';
  const plan = planProxyErrorPages({
    composeJson: compose,
    proxyServiceName: proxy,
    traefikYamlText,
    isWindows,
  });

  if (plan.action === 'skip') {
    logger.warn(
      { reason: plan.reason, trigger: reason },
      `${LOG} left as it is: ${plan.reason}`,
    );
    return plan;
  }

  const next = applyProxyErrorPagesPlan(
    { composeJson: compose, traefikYamlText },
    plan,
    proxy,
    isWindows,
  );

  // The update recreates the proxy right after: only the files are brought in
  // line, so it starts with the wiring of its new image (one recreate, not two)
  if (!recreate) {
    return writeFilesOnly({
      plan,
      proxy,
      traefikPath,
      trigger: reason,
      before: { traefikYamlText, composeJson: compose },
      next,
    });
  }

  if (plan.action === 'none' && plan.reason === WIRING_IN_PLACE) {
    const drift = await healDrift(proxy, isWindows, reason);

    if (drift.action === 'none') {
      logNothingToChange(reason, plan.reason);
    }

    return drift;
  }

  if (
    plan.action === 'none' ||
    (next.traefikYamlText === traefikYamlText &&
      isDeepStrictEqual(next.composeJson, compose))
  ) {
    logNothingToChange(reason, plan.reason);
    return { action: 'none', reason: plan.reason };
  }

  return applyAndRecreate({
    plan,
    proxy,
    traefikPath,
    trigger: reason,
    before: { traefikYamlText, composeJson: compose },
    next,
  });
};

/**
 * Runs `task` after every proxy heal queued before it (the error pages, the
 * Courier inbound port): they read and write the same two files. Never throws:
 * a failure goes to `onError`, whose answer is returned.
 */
export const oneAtATime = <T>(
  task: () => Promise<T>,
  onError: (error: unknown) => T,
): Promise<T> => {
  state.set('running', ((state.get('running') as number) ?? 0) + 1);

  const queued = (state.get('queue') as Promise<unknown>).then(async () => {
    try {
      return await task();
    } catch (error) {
      return onError(error);
    } finally {
      state.set('running', (state.get('running') as number) - 1);
    }
  });

  state.set('queue', queued);

  return queued;
};

/**
 * Brings the MOLO17 error pages wiring of the kit in line with the
 * reverse-proxy image: added when the image can serve it, removed when it
 * cannot (or the customer opted out). v0.0.286 wiring stays while the image
 * still serves it. Compose mode only.
 * Runs one at a time and never throws: a failure is logged and the caller goes on.
 */
const healProxyErrorPages: HealProxyErrorPages = options =>
  oneAtATime(
    () => run(options),
    error => {
      getLogger().error(
        { error, trigger: options.reason },
        `${LOG} failed, nothing more is changed`,
      );
      return skipped('failed');
    },
  );

export default healProxyErrorPages;
