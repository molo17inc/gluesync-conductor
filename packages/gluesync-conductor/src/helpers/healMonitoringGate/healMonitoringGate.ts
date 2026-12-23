import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { getDocker } from '../../utils/docker/getDocker';
import { getLogger } from '../../utils/logger';
import {
  assertNoControlOperation,
  LEFT_TO_CONTROL_OUTCOME,
  leftToControl,
  restoreUnlessControlHolds,
} from '../controlOperation/controlOperation';
import {
  composeFilePath,
  getBackupDir,
  refreshLastGoodFrom,
} from '../composeFile/composeBackup/composeBackup';
import { readComposeFile } from '../composeFile/readComposeFile/readComposeFile';
import writeComposeFile from '../composeFile/writeComposeFile/writeComposeFile';
import safeWriteFile from '../file/safeWriteFile/safeWriteFile';
import {
  oneAtATime,
  recreateService,
} from '../healProxyErrorPages/healProxyErrorPages';
import { getDecidedOrchestrator } from '../orchestrator/getOrchestrator/getOrchestrator';
import parseEnvFile from '../swarm/parseEnvFile/parseEnvFile';
import type {
  EnvFileValues,
  HealMonitoringGate,
  HealMonitoringGateOutcome,
  PlannedService,
} from './healMonitoringGate.model';
import {
  WIRING_IN_PLACE,
  applyMonitoringGate,
  envFilePaths,
  keepsGrafanaData,
  planMonitoringGate,
} from './monitoringGateWiring';

const LOG = '[monitoring-gate]';
const BACKUP_SUBFOLDER = 'monitoring-gate-backup';

// 20261130T134501Z
const utcStamp = (now: Readonly<Date>): string =>
  now
    .toISOString()
    .replaceAll(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');

const backupCompose = async (): Promise<string> => {
  const dir = join(
    await getBackupDir(),
    BACKUP_SUBFOLDER,
    utcStamp(new Date()),
  );
  await mkdir(dir, { recursive: true });
  await copyFile(composeFilePath(), join(dir, 'docker-compose.yml'));
  return dir;
};

// Byte for byte from the backup (writeComposeFile may reformat), then the
// last-good copy follows
const restoreCompose = async (backupDir: string): Promise<void> => {
  assertNoControlOperation(basename(composeFilePath()));
  await safeWriteFile(
    composeFilePath(),
    await readFile(join(backupDir, 'docker-compose.yml')),
  );
  await refreshLastGoodFrom(composeFilePath());
};

// A file that cannot be read (missing, say) sets nothing
const readEnvFileValues = async (
  file: string,
): Promise<Readonly<Record<string, string>>> => {
  try {
    return parseEnvFile(await readFile(file, 'utf8'));
  } catch {
    return {};
  }
};

// What each service's env_file(s) set, relative paths from the compose
// file's folder, as compose reads them
const readEnvFiles = async (
  compose: Awaited<ReturnType<typeof readComposeFile>>,
): Promise<EnvFileValues> => {
  const folder = dirname(composeFilePath());
  return Object.fromEntries(
    await Promise.all(
      Object.entries(compose.services ?? {}).map(async ([name, service]) => {
        const files = await Promise.all(
          envFilePaths(service?.env_file).map(file =>
            readEnvFileValues(resolve(folder, file)),
          ),
        );
        return [
          name,
          files.reduce((all, values) => ({ ...all, ...values }), {}),
        ] as const;
      }),
    ),
  );
};

const skipped = (reason: string): HealMonitoringGateOutcome => ({
  action: 'skip',
  reason,
});

const describe = (planned: PlannedService): string =>
  planned.action === 'add'
    ? `${planned.service}: ${[...planned.missingLabels, ...planned.missingEnv].length} setting(s) added`
    : `${planned.service}: ${planned.reason}`;

// Prometheus first: Grafana gets anonymous access only in its own recreate,
// which carries its gate in the same container
const recreateOrder = (
  services: ReadonlyArray<PlannedService>,
): ReadonlyArray<string> =>
  [...services]
    .filter(s => s.action === 'add')
    .sort(
      (a, b) => Number(a.target === 'grafana') - Number(b.target === 'grafana'),
    )
    .map(s => s.service);

const recreateAll = async (services: ReadonlyArray<string>): Promise<void> => {
  await services.reduce(
    (previous, service) => previous.then(() => recreateService(service)),
    Promise.resolve(),
  );
};

const rollBack = async (
  backupDir: string,
  services: ReadonlyArray<string>,
  error: unknown,
): Promise<'restored' | 'left-to-control'> => {
  const logger = getLogger();
  logger.error({ error }, `${LOG} recreating ${services.join(', ')} failed`);
  const held = await restoreUnlessControlHolds(() => restoreCompose(backupDir));
  if (held) {
    logger.error({ backupDir }, `${LOG} ${leftToControl(held)}`);
    return 'left-to-control';
  }
  logger.error({ backupDir }, `${LOG} compose file restored from ${backupDir}`);
  try {
    await recreateAll(services);
  } catch (error_) {
    logger.error(
      { error: error_ },
      `${LOG} recreating ${services.join(', ')} with the restored compose file failed too; start them with docker compose up -d`,
    );
  }
  return 'restored';
};

const run: HealMonitoringGate = async ({ reason: trigger }) => {
  const logger = getLogger();
  const orchestrator = await getDecidedOrchestrator(getDocker());

  if (orchestrator?.mode !== 'compose') {
    if (orchestrator?.mode === 'swarm') {
      logger.info(
        { trigger },
        `${LOG} Docker Swarm: the stack file is not changed by Conductor; add the Core Hub session middleware to the grafana and prometheus routers by hand (see the kit's docker-stack.yml)`,
      );
    }
    return skipped(
      orchestrator ? 'not compose mode' : 'Docker mode not known yet',
    );
  }

  const compose = await readComposeFile({ raw: true });
  const coreHub = process.env.CORE_HUB_NAME || 'gluesync-core-hub';

  if (!compose.services?.[coreHub]) {
    logger.info({ trigger }, `${LOG} left as it is: no ${coreHub} service`);
    return skipped(`no ${coreHub} service`);
  }

  const plan = planMonitoringGate(
    compose,
    coreHub,
    await readEnvFiles(compose),
  );
  plan.services
    .filter(s => s.action === 'skip')
    .forEach(s =>
      logger.warn(
        { trigger, service: s.service },
        `${LOG} left as it is: ${describe(s)}`,
      ),
    );
  const services = recreateOrder(plan.services);

  if (services.length === 0) {
    const reason =
      plan.services.length === 0
        ? 'no Grafana or Prometheus route'
        : WIRING_IN_PLACE;
    logger.info({ trigger }, `${LOG} nothing to change: ${reason}`);
    return { action: 'none', reason };
  }

  // The recreate is needed for the new environment, but a container without
  // a volume on its data dir starts from an empty one
  plan.services
    .filter(
      s =>
        s.action === 'add' &&
        s.target === 'grafana' &&
        !keepsGrafanaData(compose.services?.[s.service]),
    )
    .forEach(s =>
      logger.warn(
        { trigger, service: s.service },
        `${LOG} ${s.service} keeps its data dir (/var/lib/grafana) on no volume: recreating it loses what was made in the Grafana UI and not provisioned from files (dashboards, users, the admin password changed there, preferences); the provisioned dashboards and data sources come back`,
      ),
    );

  const backupDir = await backupCompose();
  logger.info(
    {
      trigger,
      backupDir,
      address: plan.address,
      changes: plan.services.map(describe),
    },
    `${LOG} Grafana and Prometheus will need a Core Hub session; backup in ${backupDir}`,
  );
  await writeComposeFile(applyMonitoringGate(compose, plan));

  try {
    await recreateAll(services);
  } catch (error) {
    return (await rollBack(backupDir, services, error)) === 'left-to-control'
      ? skipped(LEFT_TO_CONTROL_OUTCOME)
      : skipped('recreate failed, compose file restored');
  }

  logger.info(
    { trigger, recreated: services },
    `${LOG} done: ${services.join(', ')} recreated behind the Core Hub session check`,
  );
  return {
    action: 'add',
    reason: WIRING_IN_PLACE,
    recreated: services,
    backupDir,
  };
};

/**
 * Puts Grafana and Prometheus behind a Core Hub session, as the kits ship them
 * from v0.0.302: a Traefik forwardAuth middleware on every router that serves
 * /grafana or /prometheus asks Core Hub (GET /authentication/me) whether the
 * browser's session is valid, and Grafana gets anonymous Viewer access, which
 * it only ever gets together with that gate. The check fails closed: while
 * Core Hub is down or unreachable, Traefik answers Grafana and Prometheus
 * requests with an error (500) instead of letting them through. Only what is
 * missing is added (a setting in the service's env_file counts as present,
 * and Core Hub's SSL_ENABLED is read from `environment`, then its env_file).
 * A service is left alone, with a warning, when any of its routers has a
 * middleware of the customer's own, when it publishes a port on the host or
 * uses network_mode: host (it is reachable around the gate), and when the
 * label `com.molo17.conductor.monitoring-gate=false` opts it out. The compose
 * file is backed up first; the changed services are recreated, and a failed
 * recreate puts the file back. Grafana's recreate loses what was made in its
 * UI unless /var/lib/grafana is on a volume, which the kits do not ship: the
 * log says so. Compose mode only (Docker and Podman, Linux and Windows). Runs
 * one at a time with the proxy heals and never throws.
 */
const healMonitoringGate: HealMonitoringGate = options =>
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

export default healMonitoringGate;
