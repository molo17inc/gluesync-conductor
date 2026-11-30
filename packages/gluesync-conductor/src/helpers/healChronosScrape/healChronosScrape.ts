import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import https from 'node:https';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import axios from 'axios';
import type Docker from 'dockerode';

import {
  LabelPrefix,
  RawComposeFile,
  RawComposeService,
} from '../../models/composeFile.model';
import { getDocker } from '../../utils/docker/getDocker';
import { getLogger } from '../../utils/logger';
import { readComposeFile } from '../composeFile/readComposeFile/readComposeFile';
import safeWriteFile from '../file/safeWriteFile/safeWriteFile';
import { ROOT_FOLDER_PATH } from '../healTraefikConf/healTraefikConf';
import { inspectSelf } from '../orchestrator/getOrchestrator/getOrchestrator';
import planChronosScrape, {
  ChronosTarget,
  checkPlannedScrape,
  chronosTarget,
} from './planChronosScrape';

const LOG = '[chronos-scrape]';
const PROMETHEUS_CONF_IN_CONTAINER = /:(?:[a-zA-Z]:)?(\/etc\/prometheus[^:]*)/;
const CONF_FILE_NAME = 'prometheus.yml';
const PROBE_TIMEOUT_MS = 5000;

/** Tries of Chronos' /metrics, CHRONOS_PROBE_DELAY_MS apart: a Chronos just started may not answer yet. */
export const CHRONOS_PROBE_ATTEMPTS = 6;
export const CHRONOS_PROBE_DELAY_MS = 5000;

export type HealChronosScrapeOutcome = Readonly<{
  /** `no-metrics`: Chronos did not answer /metrics on any try (older Chronos, or not up yet). */
  action: 'add' | 'none' | 'no-metrics';
  reason: string;
  prometheus?: string;
}>;

export type HealChronosScrapeDeps = Readonly<{
  readCompose: () => Promise<Partial<RawComposeFile>>;
  exists: (path: string) => boolean;
  read: (path: string) => Promise<string>;
  write: (path: string, text: string) => Promise<void>;
  plan: typeof planChronosScrape;
  /** True when Chronos answers GET /metrics: older versions have no endpoint. */
  servesMetrics: (target: ChronosTarget) => Promise<boolean>;
  /** The compose project of the Conductor's own container; undefined when unknown. */
  composeProject: () => Promise<string | undefined>;
  /** Restarts the service's containers of that compose project only. */
  restartService: (serviceName: string, project: string) => Promise<number>;
  /** Runs the change of prometheus.yml and the restart under the container-action lock. */
  exclusive: (
    perform: () => Promise<HealChronosScrapeOutcome>,
  ) => Promise<HealChronosScrapeOutcome>;
  sleep: (ms: number) => Promise<void>;
}>;

export type ChronosProbeRetry = Readonly<{
  attempts: number;
  delayMs: number;
}>;

type Located = Readonly<{
  prometheusName: string;
  confPath: string;
  target: ChronosTarget;
}>;

const findService = (
  compose: Partial<RawComposeFile>,
  preferred: string,
  imagePart: string,
): string | null => {
  const services = compose.services ?? {};

  if (services[preferred]) {
    return preferred;
  }

  return (
    Object.keys(services).find(name =>
      (services[name]?.image ?? '').includes(imagePart),
    ) ?? null
  );
};

const confSource = (volume: string): string | null => {
  const normalized = volume.replace(/\\+/g, '/');
  const match = PROMETHEUS_CONF_IN_CONTAINER.exec(normalized);

  if (match?.index === undefined) {
    return null;
  }

  const source = normalized.slice(0, match.index).trim();

  return /\.ya?ml$/.test(match[1]) ? source : join(source, CONF_FILE_NAME);
};

/** The host file mounted as Prometheus' configuration, seen from the Conductor. */
export const resolvePrometheusConfPath = (
  service: Readonly<Partial<RawComposeService>> | undefined,
  exists: (path: string) => boolean,
): string | null => {
  const volumes = Array.isArray(service?.volumes)
    ? (service.volumes as ReadonlyArray<string>)
    : [];

  const candidates = [
    ...volumes
      .map(confSource)
      .filter((s): s is string => s !== null)
      .map(source =>
        source.startsWith('.')
          ? join(ROOT_FOLDER_PATH, source.replace(/^\.[\\/]?/, ''))
          : source,
      ),
    join(ROOT_FOLDER_PATH, 'prometheus', CONF_FILE_NAME),
  ];

  return candidates.find(exists) ?? null;
};

const none = (reason: string): HealChronosScrapeOutcome => {
  getLogger().info(`${LOG} nothing to change: ${reason}`);
  return { action: 'none', reason };
};

// Where the job goes, or why there is nothing to do. Read outside the lock:
// most runs end here, on a file that scrapes Chronos already.
const locate = async (
  deps: HealChronosScrapeDeps,
): Promise<Located | HealChronosScrapeOutcome> => {
  const compose = await deps.readCompose();
  const chronosName = findService(
    compose,
    process.env.CHRONOS_NAME || 'gluesync-chronos',
    'gluesync-chronos',
  );

  if (!chronosName) {
    return none('no Chronos service in the stack');
  }

  const prometheusName = findService(compose, 'prometheus', 'prometheus');

  if (!prometheusName) {
    return none('no Prometheus service in the stack');
  }

  const confPath = resolvePrometheusConfPath(
    compose.services?.[prometheusName],
    deps.exists,
  );

  if (!confPath) {
    return none('the Prometheus configuration file is not reachable');
  }

  const target = chronosTarget(
    chronosName,
    compose.services?.[chronosName] ?? {},
  );
  const plan = deps.plan(await deps.read(confPath), target);

  return plan.action === 'none'
    ? none(plan.reason)
    : { prometheusName, confPath, target };
};

// Right after `compose up` or an update that recreated it, Chronos may not
// answer yet: a few tries, a short pause apart
const answersMetrics = async (
  deps: HealChronosScrapeDeps,
  retry: ChronosProbeRetry,
  target: ChronosTarget,
  attempt = 1,
): Promise<boolean> => {
  if (await deps.servesMetrics(target)) {
    return true;
  }

  if (attempt >= retry.attempts) {
    return false;
  }

  await deps.sleep(retry.delayMs);
  return answersMetrics(deps, retry, target, attempt + 1);
};

// Under the container-action lock: the file is read and planned again, since
// an update or another run may have changed it while Chronos was probed
const addJob = async (
  deps: HealChronosScrapeDeps,
  { prometheusName, confPath, target }: Located,
): Promise<HealChronosScrapeOutcome> => {
  const current = await deps.read(confPath);
  const plan = deps.plan(current, target);

  if (plan.action === 'none') {
    return none(plan.reason);
  }

  const problem = checkPlannedScrape(current, plan.text);

  if (problem) {
    getLogger().warn(
      `${LOG} not writing ${confPath}: the planned file ${problem}`,
    );
    return { action: 'none', reason: `the planned prometheus.yml ${problem}` };
  }

  // Only the Prometheus of this stack: another stack on the host may have a
  // service of the same name
  const project = await deps.composeProject();

  if (!project) {
    return none(
      "the Conductor's own compose project is unknown, so its Prometheus cannot be told from another stack's",
    );
  }

  await deps.write(confPath, plan.text);
  const restarted = await deps.restartService(prometheusName, project);

  getLogger().info(
    `${LOG} added the ${target.scheme}://${target.host}:${target.port}/metrics job to ${confPath}; restarted ${restarted} ${prometheusName} container(s) of project ${project}`,
  );

  return {
    action: 'add',
    reason: `scraping ${target.host}:${target.port}`,
    prometheus: prometheusName,
  };
};

/**
 * Make the kit's Prometheus scrape Chronos' /metrics, so the Chronos dashboard
 * of the molo17/grafana image has data. Kits installed before Chronos had
 * metrics only scrape Core Hub. Idempotent; only adds, never changes a job.
 * Chronos is probed outside the lock; the write and the restart run under it.
 */
export const healChronosScrapeWith = async (
  deps: HealChronosScrapeDeps,
  retry: ChronosProbeRetry,
): Promise<HealChronosScrapeOutcome> => {
  const located = await locate(deps);

  if ('action' in located) {
    return located;
  }

  if (!(await answersMetrics(deps, retry, located.target))) {
    const { host } = located.target;
    getLogger().info(
      `${LOG} nothing to change: ${host} did not serve /metrics in ${retry.attempts} tries (older Chronos, or not up yet)`,
    );
    return {
      action: 'no-metrics',
      reason: `${host} does not serve /metrics yet (older Chronos, or not up yet)`,
    };
  }

  return deps.exclusive(() => addJob(deps, located));
};

const servesMetrics = async (target: ChronosTarget): Promise<boolean> => {
  try {
    const response = await axios.get(
      `${target.scheme}://${target.host}:${target.port}/metrics`,
      {
        timeout: PROBE_TIMEOUT_MS,
        // The timeout above may not cover a slow DNS lookup
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        responseType: 'text',
        validateStatus: () => true,
        // The stack's services use self-signed certificates on the internal network
        httpsAgent: new https.Agent({ rejectUnauthorized: false }),
      },
    );

    return (
      response.status === 200 &&
      String(response.data).includes('chronos_scheduler_running')
    );
  } catch {
    return false;
  }
};

/** Restarts the containers of a compose service of one compose project. */
export const restartComposeService = async (
  docker: Readonly<Pick<Docker, 'listContainers' | 'getContainer'>>,
  serviceName: string,
  project: string,
): Promise<number> => {
  const labeled = await docker.listContainers({
    filters: {
      label: [
        `${LabelPrefix.COMPOSE}.service=${serviceName}`,
        `${LabelPrefix.COMPOSE}.project=${project}`,
      ],
    },
  });

  await Promise.all(labeled.map(c => docker.getContainer(c.Id).restart()));

  return labeled.length;
};

const ownComposeProject = async (): Promise<string | undefined> => {
  const inspect = await inspectSelf(getDocker());
  const project =
    inspect?.Config?.Labels?.[`${LabelPrefix.COMPOSE}.project`]?.trim();

  return project || undefined;
};

/**
 * `exclusive` runs the change under the container-action lock; `attempts` is
 * how many times Chronos' /metrics is tried.
 */
const healChronosScrape = async (
  exclusive: HealChronosScrapeDeps['exclusive'],
  attempts = CHRONOS_PROBE_ATTEMPTS,
): Promise<HealChronosScrapeOutcome> => {
  try {
    return await healChronosScrapeWith(
      {
        readCompose: () => readComposeFile({ raw: true }),
        exists: existsSync,
        read: path => readFile(path, 'utf8'),
        // In place: Prometheus mounts this file on its own, a new inode would not reach it
        write: (path, text) => safeWriteFile(path, text, { mode: 'in-place' }),
        plan: planChronosScrape,
        servesMetrics,
        composeProject: ownComposeProject,
        restartService: (serviceName, project) =>
          restartComposeService(getDocker(), serviceName, project),
        exclusive,
        sleep: ms => sleep(ms),
      },
      { attempts, delayMs: CHRONOS_PROBE_DELAY_MS },
    );
  } catch (error) {
    getLogger().error({ error }, `${LOG} failed`);
    return { action: 'none', reason: 'failed, see the log' };
  }
};

export default healChronosScrape;
