import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getDocker } from '../../utils/docker/getDocker';
import { getLogger } from '../../utils/logger';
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
import type {
  HealMonitoringGate,
  HealMonitoringGateOutcome,
  PlannedService,
} from './healMonitoringGate.model';
import {
  WIRING_IN_PLACE,
  applyMonitoringGate,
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
  await safeWriteFile(
    composeFilePath(),
    await readFile(join(backupDir, 'docker-compose.yml')),
  );
  await refreshLastGoodFrom(composeFilePath());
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
): Promise<void> => {
  const logger = getLogger();
  logger.error({ error }, `${LOG} recreating ${services.join(', ')} failed`);
  await restoreCompose(backupDir);
  logger.error({ backupDir }, `${LOG} compose file restored from ${backupDir}`);
  try {
    await recreateAll(services);
  } catch (error_) {
    logger.error(
      { error: error_ },
      `${LOG} recreating ${services.join(', ')} with the restored compose file failed too; start them with docker compose up -d`,
    );
  }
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

  const plan = planMonitoringGate(compose, coreHub);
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
    await rollBack(backupDir, services, error);
    return skipped('recreate failed, compose file restored');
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
 * from v0.0.302: a Traefik forwardAuth middleware on their routers asks Core
 * Hub (GET /authentication/me) whether the browser's session is valid, and
 * Grafana gets anonymous Viewer access, which it only ever gets together with
 * that gate. Only what is missing is added, a router with a middleware of the
 * customer's own is left alone, and the label
 * `com.molo17.conductor.monitoring-gate=false` opts a service out. The compose
 * file is backed up first; the changed services are recreated, and a failed
 * recreate puts the file back. Compose mode only (Docker and Podman, Linux and
 * Windows). Runs one at a time with the proxy heals and never throws.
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
