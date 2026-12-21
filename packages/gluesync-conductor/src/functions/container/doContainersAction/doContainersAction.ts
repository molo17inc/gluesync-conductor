import axios, { AxiosError } from 'axios';
import semver from 'semver';
import {
  DoContainersActionHandler,
  DoContainersActionItem,
  DoContainersActionResponse,
} from './doContainersAction.model';
import createActions from '../../../helpers/dockerode/createActions/createActions';
import { readComposeFile } from '../../../helpers/composeFile/readComposeFile/readComposeFile';
import checkModuleUpdate from '../../../helpers/checkModuleUpdate/checkModuleUpdate';
import { CheckModuleUpdateResult } from '../../../helpers/checkModuleUpdate/checkModuleUpdate.model';
import updateConductorOnly from './handleUpdate/updateConductorOnly';
import {
  enableUpdateMode,
  isUpdateMode,
} from '../../../plugins/apiBlockerAsUpdating';
import { autoReboot } from '../../../helpers/autoReboot/autoReboot';
import ensureFreeSpace, {
  getUpdateMinFreeBytes,
} from '../../../helpers/file/ensureFreeSpace/ensureFreeSpace';
import { composeFilePath } from '../../../helpers/composeFile/composeBackup/composeBackup';
import getRootPath from '../../../helpers/getRootPath/getRootPath';
import restartWindows from '../../../helpers/restartAllServices/windowsRestart';
import restartLinux from '../../../helpers/restartAllServices/linuxRestart';
import {
  beginFullRestart,
  fullRestartRunningSince,
} from '../../../helpers/restartAllServices/fullRestartInProgress';
import reconcileRunningImages from '../../../helpers/composeFile/reconcileRunningImages/reconcileRunningImages';
import { STARTUP_HEAL_ACTION } from '../../../helpers/startupHeals/runStartupHeals';
import pinRunningImages from '../../../helpers/pinRunningImages/pinRunningImages';
import { PinnedImage } from '../../../helpers/pinRunningImages/pinRunningImages.model';
import migrationWithUpdate from './migrationWithUpdate/migrationWithUpdate';
import updateNormalBulk from './handleUpdate/updateNormalBulk';
import {
  beginUpdate,
  endUpdate,
  setUpdateStep,
} from '../../../helpers/updateProgress/updateProgress';
import { migrationNeeded } from '../../../helpers/migrationNeeded/migrationNeeded';
import handleGrafanaEmbeddedDashboard from '../../../helpers/handleGrafanaEmbeddedDashboard/handleGrafanaEmbeddedDashboard';
import { HandleGrafanaEmbeddedDashboardResult } from '../../../helpers/handleGrafanaEmbeddedDashboard/handleGrafanaEmbeddedDashboard.model';
import healProxyErrorPages from '../../../helpers/healProxyErrorPages/healProxyErrorPages';
import { findProxyServiceName } from '../../../helpers/healTraefikConf/healTraefikConf';
import healChronosScrape, {
  CHRONOS_PROBE_ATTEMPTS,
  CHRONOS_PROBE_DELAY_MS,
  HealChronosScrapeOutcome,
} from '../../../helpers/healChronosScrape/healChronosScrape';
import healCourierInbound from '../../../helpers/healCourierInbound/healCourierInbound';
import { getLogger } from '../../../utils/logger';
import describeFailure from '../../../helpers/describeFailure/describeFailure';
import buildDiagnosis from '../../../diagnosis/buildDiagnosis';
import buildLocalErrorReply from '../../../diagnosis/buildLocalErrorReply';
import buildOutboundErrorReply from '../../../diagnosis/buildOutboundErrorReply';
import createActionGate from '../../../helpers/actionGate/actionGate';
import enterWhenFree from '../../../helpers/actionGate/enterWhenFree';
import {
  ActionOutcome,
  RunningAction,
} from '../../../helpers/actionGate/actionGate.model';
import { RawComposeFile } from '../../../models/composeFile.model';
import {
  ReleaseChannelChoice,
  ReleaseChannelTypes,
} from '../../../models/conductor.model';
import resolveUpdateChannels from '../../../helpers/releaseChannel/resolveUpdateChannels/resolveUpdateChannels';
import isCoreHubDevModeOn from '../../../helpers/devMode/coreHubDevMode';
import { getDecidedOrchestrator } from '../../../helpers/orchestrator/getOrchestrator/getOrchestrator';
import {
  Orchestrator,
  SwarmOrchestrator,
} from '../../../helpers/orchestrator/getOrchestrator/getOrchestrator.model';
import buildMigrationRefusedOnSwarmReply from '../../../helpers/orchestrator/buildMigrationRefusedOnSwarmReply/buildMigrationRefusedOnSwarmReply';
import buildModeUnknownReply from '../../../helpers/orchestrator/buildModeUnknownReply/buildModeUnknownReply';
import forceUpdateService from '../../../helpers/swarm/forceUpdateService/forceUpdateService';
import restartSwarmStack from '../../../helpers/swarm/restartSwarmStack/restartSwarmStack';
import {
  DR_UPDATE_REFUSED_DETAILS,
  DR_UPDATE_REFUSED_ERROR,
  getDisasterRecoveryUpdateRefusal,
} from '../../../helpers/disasterRecovery/disasterRecovery';
import {
  HELPER_IMAGE_28,
  HELPER_IMAGE_CLI,
} from '../../../helpers/containerRuntime/helperImages';
import createPipelineMaintenance, {
  drainTimeoutForRequest,
  drainsPipelinesFor,
} from '../../../helpers/pipelineMaintenance/pipelineMaintenance';
import decideStandbyUpdate from '../../../helpers/disasterRecoveryStandby/disasterRecoveryStandby';
import { UpdateRefusedByPipelinesError } from '../../../helpers/pipelineMaintenance/pipelineMaintenance.errors';
import { requestPipelineResume } from '../../../helpers/pipelineResumeWatcher/pipelineResumeWatcher';
import {
  conductorRestartRequested,
  takeConductorRestart,
} from '../../../helpers/conductorRestartAfterUpdate/conductorRestartAfterUpdate';
import { UpdatePipelinesReport } from './handleUpdate/updateNormalBulk.model';
import {
  getImagePruneMode,
  pruneAfterUpdate,
  stackImageIds,
} from '../../../helpers/pruneStackImages/pruneStackImages';
import {
  ImagePruneMode,
  PruneOutcome,
} from '../../../helpers/pruneStackImages/pruneStackImages.model';
import ownComposeProject from '../../../helpers/ownComposeProject/ownComposeProject';
import {
  describeControlOperation,
  isControlOperation,
  readControlOperation,
} from '../../../helpers/controlOperation/controlOperation';

const isWindows = process.env.IS_WINDOWS?.toLowerCase() === 'true' || false;
const helperImageWindows = process.env.HELPER_IMAGE_BASE || '';
const logger = getLogger();

type Outcome = ActionOutcome<DoContainersActionResponse>;
type Request = Parameters<DoContainersActionHandler>[0];
type Docker = Request['server']['docker'];
type ContainerAction = (id: string) => Promise<any>;
type Ids = ReadonlyArray<string>;

const CONDUCTOR_NAME = 'gluesync-conductor';
const CHRONOS_NAME = 'gluesync-chronos';
const MIN_CORE_HUB_VERSION = '2.2.0';
const ACTION_FAILED = 'Failed to do containers action';

// Seconds a refused caller should wait before asking again: a pull plus
// recreate plus the stability window of one service.
const RETRY_AFTER_SECONDS = '30';

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const ok = (body: DoContainersActionResponse): Outcome => ({
  statusCode: 200,
  body,
});

const failed = (
  statusCode: number,
  error: string,
  details: string,
): Outcome => ({
  statusCode,
  body: { success: false, error, details },
});

// One container action at a time (see actionGate). A retry of the same action
// on the same ids joins the running one and gets its result, so a request that
// lost its connection mid-update (the reverse proxy it travels through was just
// recreated) ends with the real outcome instead of a refusal. While Gluesync
// Control updates, restores or rolls back the stack the gate is busy with it:
// requests are refused, and the startup heals and the other work that waits
// for the gate wait for Control too.
const gate = createActionGate<DoContainersActionResponse>({
  onThrow: error =>
    buildLocalErrorReply(error, ACTION_FAILED) ??
    failed(500, ACTION_FAILED, errorMessage(error)),
  externalHold: () => readControlOperation(),
});

/** True while an update, restart or other container action is running, Gluesync Control's included. */
export const isContainerActionRunning = (): boolean =>
  gate.current() !== undefined;

/**
 * Runs `perform` as a container action of its own: it holds the same lock as an
 * update or a restart, so none of them runs meanwhile and the other way round.
 * The disaster-recovery setup recreates Core Hub and Chronos under it.
 */
export const enterContainerAction = (
  key: Readonly<{ action: string; ids: ReadonlyArray<string> }>,
  perform: () => Promise<Outcome>,
) => gate.enter(key, perform);

/**
 * Runs `perform` as a container action of its own, `action` with no ids,
 * waiting for the lock when another action holds it, and returns its value.
 */
export const runAsContainerActionWhenFree = async <T>(
  action: string,
  perform: () => Promise<T>,
): Promise<T> => {
  const settled = new Map<'result', PromiseSettledResult<T>>();

  await enterWhenFree(enterContainerAction, { action, ids: [] }, async () => {
    // Started on the next tick: the gate records the action only once this returns
    const [result] = await Promise.allSettled([
      Promise.resolve().then(perform),
    ]);
    settled.set('result', result);
    return ok({ success: true, data: { containers: [] } });
  });

  const result = settled.get('result');

  if (result?.status === 'fulfilled') {
    return result.value;
  }

  throw result?.reason ?? new Error(`${action} did not run`);
};

/**
 * The Chronos scrape heal on its own (startup, or after an update's reply):
 * Chronos is probed outside the lock, the change of prometheus.yml and the
 * Prometheus restart wait for it.
 */
export const healChronosScrapeWhenFree = (
  attempts?: number,
): Promise<HealChronosScrapeOutcome> =>
  healChronosScrape(
    perform => runAsContainerActionWhenFree('chronos-scrape', perform),
    attempts,
  );

// One reply item per settled action, in the order the ids were given.
const toItems = (
  ids: Ids,
  results: ReadonlyArray<PromiseSettledResult<any>>,
): ReadonlyArray<DoContainersActionItem> =>
  results.map((result, index) => ({
    id: ids[index],
    status: result.status === 'fulfilled' ? 'OK' : 'ERROR',
    message:
      result.status === 'fulfilled'
        ? result.value
        : describeFailure(result.reason),
  }));

// ---------------------------------------------------------------- update

// take first 3 parts
const normalizeVersion = (v: string): string =>
  v.split('-')[0].split('.').slice(0, 3).join('.');

// Core-hub version check: whether the core-hub on offer is recent enough for
// the v2 migration. A failed lookup counts as "no".
const coreHubNeedsMigration = async (
  req: Readonly<Request>,
  composeJson: Readonly<RawComposeFile>,
  releaseChannel: ReleaseChannelChoice,
): Promise<boolean> => {
  const CORE_HUB_NAME = process.env.CORE_HUB_NAME || 'gluesync-core-hub';
  try {
    const coreHubInfo = await checkModuleUpdate(
      req.server.docker,
      composeJson,
      releaseChannel,
      CORE_HUB_NAME,
    );
    const semVerVersion = normalizeVersion(coreHubInfo?.availableVersion || '');

    req.log.debug(`[update-handler] Core-hub latest: ${semVerVersion}`);

    return semver.gte(semVerVersion, MIN_CORE_HUB_VERSION);
  } catch (error) {
    req.log.warn(
      `[update-handler] Failed to fetch core-hub version → assuming migration needed ${errorMessage(error)}`,
    );
    return false;
  }
};

const migrationFlowNeeded = async (): Promise<boolean> => {
  const needsMigration = await migrationNeeded();

  logger.debug(
    { needsMigration },
    '[update-handler] migrationNeeded() returned:',
    needsMigration,
  );

  return needsMigration;
};

const runMigration = async (
  requestIds: Ids,
  releaseChannel: ReleaseChannelChoice,
  docker: Readonly<Docker>,
): Promise<Outcome> => {
  logger.debug('[update-handler] Entering MIGRATION FLOW');

  try {
    await migrationWithUpdate(
      requestIds,
      releaseChannel,
      isWindows,
      helperImageWindows,
      docker,
    );

    return ok({
      success: true,
      data: {
        containers: [
          { id: 'ALL', status: 'OK', message: 'v2 Migration complete' },
        ],
      },
    });
  } catch (error) {
    return (
      buildLocalErrorReply(error, 'Migration failed') ??
      failed(500, 'Migration failed', errorMessage(error))
    );
  }
};

// "Update all" (no ids) or just the conductor, while a conductor release is
// out: the conductor goes alone, through the self-update helper.
const isConductorOnlyUpdate = (
  conductorInfo: CheckModuleUpdateResult | null,
  requestIds: Ids,
): conductorInfo is CheckModuleUpdateResult =>
  conductorInfo?.needsUpdate === true &&
  (requestIds.length === 0 ||
    (requestIds.length === 1 && requestIds[0] === CONDUCTOR_NAME));

// Pruning through the Docker API only reaches the manager this Conductor runs
// on: the other nodes keep their images, so it would be a partial clean-up
const skipPruneOnSwarm = (): PruneOutcome => {
  logger.info(
    '[update-handler] swarm mode: not pruning images, only the manager would be pruned',
  );

  return {};
};

// UPDATE_IMAGE_PRUNE, read once per update; undefined on Swarm, which prunes
// nothing.
const pruneModeFor = (swarm: boolean): ImagePruneMode | undefined =>
  swarm ? undefined : getImagePruneMode();

// What the stack runs before anything is pulled: an old image whose tag the
// update moves may keep no name, or a tag that cannot be ordered, to tell it
// is the stack's. Read only for the stack prune, the one mode that uses it.
const stackImagesBeforeUpdate = async (
  docker: Readonly<Docker>,
  composeJson: Readonly<RawComposeFile>,
  pruneMode: ImagePruneMode | undefined,
): Promise<ReadonlySet<string>> => {
  if (pruneMode !== 'stack') {
    return new Set();
  }

  const project = await ownComposeProject(docker).catch((error: unknown) => {
    logger.warn(
      { error: errorMessage(error) },
      "[image-prune] could not read the Conductor's own compose project",
    );

    return undefined;
  });

  return stackImageIds(docker, composeJson, project);
};

const pruneImagesAfterUpdate = (
  docker: Readonly<Docker>,
  composeJson: Readonly<RawComposeFile>,
  ranBefore: ReadonlySet<string>,
  pruneMode: ImagePruneMode | undefined,
): Promise<PruneOutcome> =>
  pruneMode === undefined
    ? Promise.resolve(skipPruneOnSwarm())
    : pruneAfterUpdate(docker, composeJson, ranBefore, pruneMode);

// If the grafana image carries the new embedded-dashboard tag, its host bind
// mounts are stripped and the container recreated so the baked-in
// dashboards/datasources are used. Idempotent no-op otherwise.
const recreateGrafanaIfEmbedded = async (
  req: Readonly<Request>,
  orchestrator: Readonly<Orchestrator>,
): Promise<ReadonlyArray<DoContainersActionItem>> => {
  // On Swarm the service is changed through the Swarm API, never recreated by
  // docker compose
  const grafanaEmbedded: HandleGrafanaEmbeddedDashboardResult =
    await handleGrafanaEmbeddedDashboard(
      orchestrator.mode === 'swarm'
        ? {
            swarm: {
              docker: req.server.docker,
              namespace: orchestrator.namespace,
            },
          }
        : undefined,
    );

  if (!grafanaEmbedded.applied) {
    return [];
  }

  req.log.info(
    { service: grafanaEmbedded.serviceId },
    '[update-handler] grafana recreated with embedded dashboard',
  );

  return [
    {
      id: grafanaEmbedded.serviceId,
      status: 'OK',
      message: 'Grafana recreated with embedded dashboard (volumes removed).',
    },
  ];
};

const WIRING_VERB: Readonly<Record<string, string>> = {
  add: 'added',
  remove: 'removed',
  convert: 'converted',
  recreate: 'recreated',
};

// The MOLO17 error pages wiring follows the reverse-proxy image the update
// just left in the compose file (see healProxyErrorPages). Compose only; it
// never fails the update.
const healProxyErrorPagesAfterUpdate = async (
  req: Readonly<Request>,
  orchestrator: Readonly<Orchestrator>,
): Promise<ReadonlyArray<DoContainersActionItem>> => {
  if (orchestrator.mode !== 'compose') {
    return [];
  }

  const outcome = await healProxyErrorPages({ reason: 'update' });

  if (!outcome.recreated) {
    return [];
  }

  req.log.info(
    { service: outcome.recreated, action: outcome.action },
    '[update-handler] error pages wiring changed, reverse-proxy recreated',
  );

  return [
    {
      id: outcome.recreated,
      status: 'OK',
      message: `MOLO17 error pages wiring ${WIRING_VERB[outcome.action] ?? 'changed'} (${outcome.reason}); reverse-proxy recreated.`,
    },
  ];
};

// The error pages wiring follows the reverse-proxy image. Brought in line once
// the new image is pulled and before the update recreates the proxy, the
// proxy is recreated once: the heal after the update then finds nothing to
// do. A second recreate cut the requests that came back through the new proxy
// (the UI's retry of the update, 2026-11-30).
const wireProxyBeforeRecreate =
  (proxy: string | null) =>
  async (id: string): Promise<void> => {
    if (id !== proxy) {
      return;
    }

    const outcome = await healProxyErrorPages({
      reason: 'update',
      recreate: false,
    });

    // Files written (a backup was taken)
    if (outcome.backupDir) {
      logger.info(
        { service: id, action: outcome.action, reason: outcome.reason },
        '[update-handler] error pages wiring changed before the reverse-proxy is recreated',
      );
    }
  };

const COREHUB_RECREATE_MESSAGE: Readonly<Record<string, string>> = {
  recreated: 'Core Hub recreated to apply the Courier route labels.',
  failed: 'Recreating Core Hub to apply the Courier route labels failed.',
  cooldown:
    'Core Hub still lacks the Courier route labels after a recreate; not tried again yet.',
};

// An update can bring a Chronos that serves /metrics: make Prometheus scrape it.
// One try here, under the update's own lock, so the reply waits no longer than
// for a single probe. A Chronos the update just recreated may not answer yet:
// the other tries run after the reply, each change under the lock again.
const healChronosScrapeAfterUpdate = async (
  orchestrator: Readonly<Orchestrator>,
): Promise<ReadonlyArray<DoContainersActionItem>> => {
  if (orchestrator.mode !== 'compose') {
    return [];
  }

  const outcome = await healChronosScrape(perform => perform(), 1);

  if (outcome.action === 'no-metrics') {
    setTimeout(() => {
      healChronosScrapeWhenFree(CHRONOS_PROBE_ATTEMPTS - 1).catch(
        () => undefined,
      );
    }, CHRONOS_PROBE_DELAY_MS).unref();
  }

  return outcome.action === 'add' && outcome.prometheus
    ? [
        {
          id: outcome.prometheus,
          status: 'OK',
          message: `Prometheus now scrapes Chronos metrics (${outcome.reason}).`,
        },
      ]
    : [];
};

// The Courier inbound port 8090 of the kits (see healCourierInbound), added
// when an install still lacks part of it. Compose only; it never fails the update.
const healCourierInboundAfterUpdate = async (
  req: Readonly<Request>,
  orchestrator: Readonly<Orchestrator>,
): Promise<ReadonlyArray<DoContainersActionItem>> => {
  if (orchestrator.mode !== 'compose') {
    return [];
  }

  const outcome = await healCourierInbound({ reason: 'update' });
  const coreHubName = process.env.CORE_HUB_NAME || 'gluesync-core-hub';
  const wired: ReadonlyArray<DoContainersActionItem> =
    outcome.action === 'add'
      ? [
          {
            id: outcome.recreated ?? coreHubName,
            status: 'OK',
            message: `Courier inbound port 8090 ${outcome.missing?.every(part => part === 'Core Hub scheme') ? 'route updated' : 'wired'} (${outcome.reason})${outcome.recreated ? '; reverse-proxy recreated' : ''}.`,
          },
        ]
      : [];
  const coreHub: ReadonlyArray<DoContainersActionItem> = outcome.coreHub
    ? [
        {
          id: coreHubName,
          status: outcome.coreHub === 'failed' ? 'ERROR' : 'OK',
          message: COREHUB_RECREATE_MESSAGE[outcome.coreHub],
        },
      ]
    : [];

  if (wired.length + coreHub.length > 0) {
    req.log.info(
      {
        proxy: outcome.recreated,
        missing: outcome.missing,
        coreHub: outcome.coreHub,
      },
      '[update-handler] Courier inbound port wiring changed',
    );
  }

  return [...wired, ...coreHub];
};

const migrationRefusedOnSwarm = (): Outcome => ({
  statusCode: 501,
  body: buildMigrationRefusedOnSwarmReply(),
});

type ConductorRefusalSplit = Readonly<{
  refusedItems: ReadonlyArray<DoContainersActionItem>;
  wantedIds: Ids;
  nothingToUpdate: boolean;
}>;

// The Conductor is not moved to an older version nobody asked for (Compose and
// Swarm), nor on Swarm to a version that is not newer than itself: it gets an
// ERROR item with the reason, and the rest of the request goes on
const splitConductorRefusal = (
  conductorRefusal: string | undefined,
  requestIds: Ids,
): ConductorRefusalSplit => {
  const conductorAsked =
    requestIds.length === 0 || requestIds.includes(CONDUCTOR_NAME);
  const refusedItems: ReadonlyArray<DoContainersActionItem> =
    conductorRefusal && conductorAsked
      ? [{ id: CONDUCTOR_NAME, status: 'ERROR', message: conductorRefusal }]
      : [];
  const wantedIds = conductorRefusal
    ? requestIds.filter(id => id !== CONDUCTOR_NAME)
    : requestIds;

  return {
    refusedItems,
    wantedIds,
    // Only the Conductor was asked for: an empty list must not mean "all"
    nothingToUpdate:
      Boolean(conductorRefusal) &&
      requestIds.length > 0 &&
      wantedIds.length === 0,
  };
};

type UpdateBranchArgs = Readonly<{
  nothingToUpdate: boolean;
  conductorInfo: CheckModuleUpdateResult | null;
  composeJson: RawComposeFile;
  wantedIds: Ids;
  bulkIds: Ids;
  releaseChannel: ReleaseChannelChoice;
  swarm: boolean;
  namespace?: string;
  docker: Readonly<Docker>;
  drainTimeoutSeconds?: number;
  // The standby site of a disaster-recovery pair: its Core Hub runs no
  // pipeline and serves no REST API, so there is nothing to drain
  standbyUpdate?: boolean;
}>;

const runUpdateBranch = async (
  updateAction: ContainerAction,
  {
    nothingToUpdate,
    conductorInfo,
    composeJson,
    wantedIds,
    bulkIds,
    releaseChannel,
    swarm,
    namespace,
    docker,
    drainTimeoutSeconds,
    standbyUpdate = false,
  }: UpdateBranchArgs,
) => {
  if (nothingToUpdate) {
    return { orderedIds: [], results: [] };
  }

  if (isConductorOnlyUpdate(conductorInfo, wantedIds)) {
    return updateConductorOnly(updateAction, conductorInfo, composeJson, {
      swarm,
    });
  }

  // Only this branch can include Core Hub: a Conductor self-update never
  // pauses the pipelines, a modules-only update does not either (see
  // updateNormalBulk)
  try {
    return await updateNormalBulk(
      updateAction,
      composeJson,
      bulkIds,
      releaseChannel,
      {
        swarm,
        namespace,
        docker,
        ...(drainsPipelinesFor(standbyUpdate) && {
          pipelineMaintenance: createPipelineMaintenance({
            drainTimeoutMs: drainTimeoutForRequest(drainTimeoutSeconds),
          }),
        }),
        conductorRestarts: conductorRestartRequested,
      },
    );
  } finally {
    // Pipelines the update could not resume in time (Core Hub slow to answer)
    // are resumed once Core Hub is back, without a deadline (GS-1567)
    requestPipelineResume('update-finished');
  }
};

const pipelinesNote = (report: Readonly<UpdatePipelinesReport>): string => {
  const unreachable = report.notPausedReason
    ? ` No pipeline was put in maintenance mode: ${report.notPausedReason}.`
    : '';
  const afterRestart =
    report.resumeAfterRestart && report.paused.length > 0
      ? ` Resumed once the Conductor has restarted: ${report.paused.join(', ')}.`
      : '';
  const notResumed =
    report.notResumed.length > 0
      ? ` Still in maintenance mode, resumed as soon as Core Hub answers again: ${report.notResumed
          .map(n => `${n.id} (${n.error})`)
          .join(', ')}.`
      : '';
  return `${unreachable}${afterRestart}${notResumed}`;
};

// The pipelines held for the update go on Core Hub's item: added fields only,
// the item keeps its id, status and message
const withPipelines = (
  items: ReadonlyArray<DoContainersActionItem>,
  report: Readonly<UpdatePipelinesReport> | undefined,
): ReadonlyArray<DoContainersActionItem> =>
  report
    ? items.map(item =>
        item.id === report.service
          ? {
              ...item,
              message: `${item.message}${pipelinesNote(report)}`,
              pausedPipelines: report.paused,
              resumedPipelines: report.resumed,
            }
          : item,
      )
    : items;

// Logs the per-component channels and returns the channel choice: without
// overrides or allowed downgrades, the plain channel as before.
const releaseChannelOf = (
  req: Readonly<Request>,
  selection: Readonly<
    Awaited<ReturnType<typeof resolveUpdateChannels>>['selection']
  >,
  overridesIgnored: boolean,
): ReleaseChannelChoice => {
  if (overridesIgnored) {
    req.log.warn(
      '[update-handler] per-component release channels are saved but Core Hub dev mode is off: every component follows the deployment channel',
    );
  } else if (Object.keys(selection.overrides).length > 0) {
    req.log.info(
      { overrides: selection.overrides },
      '[update-handler] per-component release channels (dev mode)',
    );
  }
  return Object.keys(selection.overrides).length === 0 &&
    selection.allowDowngrade.length === 0
    ? selection.channel
    : selection;
};

// The disaster-recovery guard of an update: refused (409) on a site of a pair,
// except on the standby as a step of a pair update cycle (standbyUpdate).
const disasterRecoveryGate = async (
  req: Readonly<Request>,
  composeJson: Parameters<typeof getDisasterRecoveryUpdateRefusal>[0],
  requestIds: Ids,
): Promise<{ refused?: Outcome; standbyUpdate: boolean }> => {
  if (!(await getDisasterRecoveryUpdateRefusal(composeJson, requestIds))) {
    return { standbyUpdate: false };
  }
  const standby = await decideStandbyUpdate(req.body.pairRunId);
  if (standby.allowed) {
    return { standbyUpdate: true };
  }
  req.log.warn(
    { ids: requestIds, reason: standby.reason },
    '[update-handler] refused: disaster recovery is enabled on this Core Hub',
  );
  return {
    standbyUpdate: false,
    refused: failed(
      409,
      DR_UPDATE_REFUSED_ERROR,
      standby.reason
        ? `${standby.reason}. ${DR_UPDATE_REFUSED_DETAILS}`
        : DR_UPDATE_REFUSED_DETAILS,
    ),
  };
};

const performUpdate = async (
  req: Readonly<Request>,
  requestIds: Ids,
  deploymentChannel: ReleaseChannelTypes,
  orchestrator: Readonly<Orchestrator>,
): Promise<Outcome> => {
  const swarm = orchestrator.mode === 'swarm';
  logger.info('[update-handler] Update action triggered');

  // Before anything is pulled or written: a disk that fills up halfway is what
  // used to leave the compose file empty.
  await ensureFreeSpace([composeFilePath()], getUpdateMinFreeBytes());

  // A compose file naming an older tag than the one running would make the
  // rollbacks below downgrade the service (GS-1485): the running tags go in
  // first, so the snapshot taken next is of what really runs. It must not stop
  // the update.
  if (!swarm) {
    await reconcileRunningImages(req.server.docker).catch(error => {
      req.log.error(
        { error: errorMessage(error) },
        '[compose-reconcile] could not reconcile the compose file with the running images: updating anyway',
      );
    });
  }

  const composeJson = await readComposeFile({ raw: true });

  // Per-component channels (saved in the compose file, used only while Core
  // Hub's dev mode is on) and the services the caller allowed to go back to an
  // older version
  const { selection, overridesIgnored } = await resolveUpdateChannels(
    deploymentChannel,
    composeJson,
    () =>
      isCoreHubDevModeOn({
        authorization: req.headers.authorization,
        cookie: req.headers.cookie,
      }),
    req.body.allowDowngrade ?? [],
  );

  const releaseChannel = releaseChannelOf(req, selection, overridesIgnored);

  // A site of a disaster-recovery pair is upgraded with Gluesync Control, one
  // site at a time: an in-place update here would migrate the databases of the
  // active site and leave the standby unable to take over. Nothing is pulled
  // or written.
  // The one exception: the standby site, as a step of a pair update cycle.
  const drGate = await disasterRecoveryGate(req, composeJson, requestIds);
  if (drGate.refused) {
    return drGate.refused;
  }

  req.log.debug(
    `Checking for conductor update, ids length=${requestIds.length}`,
  );

  // Images before this update, so failed services can be rolled back.
  const updateAction = createActions({
    docker: req.server.docker,
    previousImages: Object.fromEntries(
      Object.entries(composeJson.services ?? {}).map(([id, service]) => [
        id,
        service?.image,
      ]),
    ),
    ...(!swarm && {
      beforeRecreate: wireProxyBeforeRecreate(
        findProxyServiceName(composeJson),
      ),
    }),
  }).update;

  const conductorInfo = await checkModuleUpdate(
    req.server.docker,
    composeJson,
    releaseChannel,
    CONDUCTOR_NAME,
  );

  req.log.debug(`Checking for chronos update, ids length=${requestIds.length}`);

  const chronosInfo = await checkModuleUpdate(
    req.server.docker,
    composeJson,
    releaseChannel,
    CHRONOS_NAME,
  );

  const coreHubEligible = await coreHubNeedsMigration(
    req,
    composeJson,
    releaseChannel,
  );

  // --- Decide migration flow ---
  const modulesCurrent =
    !conductorInfo?.needsUpdate && !chronosInfo?.needsUpdate;
  if (modulesCurrent && coreHubEligible && (await migrationFlowNeeded())) {
    return swarm
      ? migrationRefusedOnSwarm()
      : runMigration(requestIds, releaseChannel, req.server.docker);
  }

  logger.debug('[update-handler] Entering  NORMAL UPDATE FLOW');

  // A refused Conductor (a downgrade nobody asked for, or on Swarm a version
  // that is not newer) is reported, the rest goes on
  const { refusedItems, wantedIds, nothingToUpdate } = splitConductorRefusal(
    conductorInfo?.refusal,
    requestIds,
  );

  const pruneMode = pruneModeFor(swarm);
  const ranBefore = await stackImagesBeforeUpdate(
    req.server.docker,
    composeJson,
    pruneMode,
  );

  const bulkIds =
    wantedIds.length === 0 && chronosInfo?.needsUpdate
      ? [CHRONOS_NAME]
      : wantedIds;
  const branchResult = await runUpdateBranch(updateAction, {
    nothingToUpdate,
    conductorInfo,
    composeJson,
    wantedIds,
    bulkIds,
    releaseChannel,
    swarm,
    namespace:
      orchestrator.mode === 'swarm' ? orchestrator.namespace : undefined,
    docker: req.server.docker,
    drainTimeoutSeconds: req.body.drainTimeoutSeconds,
    standbyUpdate: drGate.standbyUpdate,
  });

  const ids =
    'id' in branchResult ? [branchResult.id] : branchResult.orderedIds;
  const { results } = branchResult;
  const pipelines =
    'pipelines' in branchResult ? branchResult.pipelines : undefined;

  req.log.debug(`Container action update: ${JSON.stringify(results)}`);

  setUpdateStep('Finishing');

  const grafanaItems = await recreateGrafanaIfEmbedded(req, orchestrator);
  const proxyItems = await healProxyErrorPagesAfterUpdate(req, orchestrator);
  const courierItems = await healCourierInboundAfterUpdate(req, orchestrator);
  const chronosScrapeItems = await healChronosScrapeAfterUpdate(orchestrator);
  const pruneOutcome = await pruneImagesAfterUpdate(
    req.server.docker,
    composeJson,
    ranBefore,
    pruneMode,
  );

  return ok({
    success: true,
    data: {
      ...pruneOutcome,
      containers: [
        ...withPipelines(toItems(ids, results), pipelines),
        ...refusedItems,
        ...grafanaItems,
        ...proxyItems,
        ...courierItems,
        ...chronosScrapeItems,
      ],
    },
  });
};

// ---------------------------------------------------------------- restart

const conductorRestartItem = (serviceName: string): DoContainersActionItem => ({
  id: serviceName,
  status: 'OK',
  message: `Conductor ${serviceName} restart initiated.`,
});

// Swarm replaces the task of its own service: no helper container, and no
// update mode either, Swarm rolls back a task that does not start
const restartSelfOnSwarm = (
  req: Readonly<Request>,
  orchestrator: Readonly<SwarmOrchestrator>,
): void => {
  const { namespace, selfService } = orchestrator;

  req.log.info(
    { service: selfService },
    '[conductor-restart] swarm: restarting the conductor service',
  );

  setImmediate(() => {
    forceUpdateService(req.server.docker, `${namespace}_${selfService}`).catch(
      error => {
        req.log.error({ error }, '[conductor-restart] service restart failed');
      },
    );
  });
};

// Reboots the conductor once the reply has gone out: the reply is sent as soon
// as the outcome is returned, before the next macrotask. Update mode blocks
// incoming requests meanwhile.
const rebootConductorAfterReply = (
  req: Readonly<Request>,
  serviceName: string,
  orchestrator: Readonly<Orchestrator>,
): void => {
  if (orchestrator.mode === 'swarm') {
    restartSelfOnSwarm(req, orchestrator);
    return;
  }

  req.log.info(
    { service: serviceName },
    '[conductor-restart] triggering conductor restart',
  );

  enableUpdateMode();

  setImmediate(() => {
    autoReboot({
      hostProjectDir: getRootPath({ basePath: process.env.BASE_PATH }),
      serviceName,
      helperImage: isWindows ? helperImageWindows : HELPER_IMAGE_CLI,
      log: msg => req.log.info({ msg }, '[conductor-restart] restart log'),
    }).catch(error => {
      req.log.error({ error }, '[conductor-restart] autoReboot failed');
    });
  });
};

const PIN_EFFECT: Readonly<Record<PinnedImage['composeIs'], string>> = {
  older: 'downgraded',
  newer: 'upgraded',
  equal: 'changed',
  unknown: 'changed',
};

// A restart brings back the versions that run: what the compose file said instead
const pinnedItem = (pin: Readonly<PinnedImage>): DoContainersActionItem => ({
  id: pin.service,
  status: 'OK',
  message: `Kept ${pin.runningImage}: the compose file named ${pin.composeImage}, and restarting on it would have ${PIN_EFFECT[pin.composeIs]} ${pin.service}.`,
});

// No ids: the whole stack, conductor included, through a helper container that
// runs once the reply has gone out.
const restartFullStack = async (req: Readonly<Request>): Promise<Outcome> => {
  req.log.info('[conductor-restart] full stack restart requested');

  // The action gate is free again as soon as this replies, long before the
  // helper is done: a second restart would run `down` and `up` against the
  // first one. Refused, not queued: the caller asked for one restart.
  const runningSince = await fullRestartRunningSince(req.server.docker);

  if (runningSince) {
    req.log.warn(
      { since: runningSince },
      '[conductor-restart] refused: a full stack restart is already running',
    );
    return failed(
      409,
      'A full stack restart is already in progress',
      `Started at ${runningSince}; try again when the stack is back up`,
    );
  }

  const endFullRestart = beginFullRestart();

  // `compose up` recreates every service from the compose file: one that
  // names another tag than its container runs would change version
  const pins = await pinRunningImages(req.server.docker).catch(error => {
    endFullRestart();
    throw error;
  });

  enableUpdateMode();

  setImmediate(() => {
    const hostProjectDir = getRootPath({ basePath: process.env.BASE_PATH });
    const restartFn = isWindows ? restartWindows : restartLinux;

    restartFn({
      hostProjectDir,
      helperImage: isWindows ? helperImageWindows : HELPER_IMAGE_28,
    })
      .catch(error => {
        req.log.error({ error }, '[conductor-restart] full restart failed');
      })
      .finally(endFullRestart);
  });

  return ok({
    success: true,
    data: {
      containers: [
        { id: 'ALL', status: 'OK', message: 'Full stack restart initiated.' },
        ...pins.map(pinnedItem),
      ],
    },
  });
};

// No ids on Swarm: every stack service, the conductor last, all after the
// reply (the rollouts take longer than a request should)
const restartFullStackOnSwarm = async (
  req: Readonly<Request>,
  orchestrator: Readonly<SwarmOrchestrator>,
): Promise<Outcome> => {
  req.log.info('[conductor-restart] swarm: full stack restart requested');

  // Same as on compose: the action gate is free again once this replies, and a
  // second request would start a second set of rollouts (2026-11-10)
  const runningSince = await fullRestartRunningSince(req.server.docker);

  if (runningSince) {
    req.log.warn(
      { since: runningSince },
      '[conductor-restart] swarm: refused: a full stack restart is already running',
    );
    return failed(
      409,
      'A full stack restart is already in progress',
      `Started at ${runningSince}; try again when the stack is back up`,
    );
  }

  const endFullRestart = beginFullRestart();

  setImmediate(() => {
    // The conductor is rolled out last, so this mark ends with the old
    // conductor: fine, the other services are done by then
    restartSwarmStack(req.server.docker, orchestrator)
      .then(results => {
        req.log.info(
          { results },
          '[conductor-restart] swarm: full stack restart done',
        );
      })
      .catch(error => {
        req.log.error({ error }, '[conductor-restart] full restart failed');
      })
      .finally(endFullRestart);
  });

  return ok({
    success: true,
    data: {
      containers: [
        { id: 'ALL', status: 'OK', message: 'Full stack restart initiated.' },
      ],
    },
  });
};

const performRestart = async (
  req: Readonly<Request>,
  action: ContainerAction,
  requestIds: Ids,
  orchestrator: Readonly<Orchestrator>,
): Promise<Outcome> => {
  const CONDUCTOR_SERVICE =
    orchestrator.mode === 'swarm'
      ? orchestrator.selfService
      : process.env.CONDUCTOR_NAME || 'gluesync-conductor';

  if (requestIds.length === 0) {
    return orchestrator.mode === 'swarm'
      ? restartFullStackOnSwarm(req, orchestrator)
      : restartFullStack(req);
  }

  // Only the conductor: nothing to restart in-process, just the reboot.
  if (requestIds.length === 1 && requestIds[0] === CONDUCTOR_SERVICE) {
    rebootConductorAfterReply(req, CONDUCTOR_SERVICE, orchestrator);
    return ok({
      success: true,
      data: { containers: [conductorRestartItem(CONDUCTOR_SERVICE)] },
    });
  }

  // Every other service now; the conductor, if listed, after the reply.
  const hasConductor = requestIds.includes(CONDUCTOR_SERVICE);
  const idsToRestart = requestIds.filter(id => id !== CONDUCTOR_SERVICE);
  const results = await Promise.allSettled(idsToRestart.map(action));

  req.log.debug(`Container action restart: ${JSON.stringify(results)}`);

  const serviceContainers = toItems(idsToRestart, results);

  if (!hasConductor) {
    return ok({ success: true, data: { containers: serviceContainers } });
  }

  rebootConductorAfterReply(req, CONDUCTOR_SERVICE, orchestrator);

  return ok({
    success: true,
    data: {
      containers: [
        ...serviceContainers,
        conductorRestartItem(CONDUCTOR_SERVICE),
      ],
    },
  });
};

// ---------------------------------------------------------------- failures

const axiosDetails = (axiosError: Readonly<AxiosError>): string => {
  const responseData = axiosError.response?.data;

  if (typeof responseData === 'string') {
    return responseData;
  }

  if (responseData && typeof responseData === 'object') {
    return (
      (responseData as any).message ??
      (responseData as any).error ??
      JSON.stringify(responseData)
    );
  }

  return axiosError.message;
};

const failureOutcome = async (error: unknown): Promise<Outcome> => {
  // The running pipelines could not be put in maintenance mode: refused
  // before any image changed, the ones paused already resumed
  if (error instanceof UpdateRefusedByPipelinesError) {
    return failed(error.statusCode, error.title, error.message);
  }

  // A full disk or a corrupt compose file is this install's own problem.
  const local = buildLocalErrorReply(error, ACTION_FAILED);

  if (local) {
    return local;
  }

  // Failures reaching MOLO17's own services (backoffice) are diagnosed:
  // who is at fault and what to do, instead of a bare upstream status.
  const outbound = await buildOutboundErrorReply(error);

  if (outbound) {
    return {
      statusCode: outbound.statusCode,
      body: {
        ...outbound.body,
        // Keeps the established title for this action while `diagnosis` carries the cause.
        error: ACTION_FAILED,
        details: [outbound.body.diagnosis.fallback.title, outbound.body.details]
          .filter(Boolean)
          .join(' - '),
      },
    };
  }

  return axios.isAxiosError(error)
    ? failed(error.response?.status ?? 500, ACTION_FAILED, axiosDetails(error))
    : failed(500, ACTION_FAILED, describeFailure(error));
};

// Tells a Docker outage apart from an action that failed on its own.
const logDockerReachable = async (req: Readonly<Request>): Promise<void> => {
  try {
    await req.server.docker.ping();
    req.log.debug('Docker daemon is responding to ping');
  } catch (pingError) {
    req.log.error(`Docker daemon ping failed: ${errorMessage(pingError)}`);
  }
};

// ---------------------------------------------------------------- handler

const perform = async (req: Readonly<Request>): Promise<Outcome> => {
  const containerAction = req.body.action;
  const requestIds: Ids = req.body.ids || [];
  const releaseChannel = req.body.releaseChannel || 'ga';

  try {
    // Block all actions except restart when update mode is active
    if (isUpdateMode() && containerAction !== 'restart') {
      return {
        statusCode: 503,
        body: {
          success: false,
          error: 'Conductor is updating',
          details: 'Only restart operations are allowed during update mode',
          diagnosis: buildDiagnosis({ code: 'CONDUCTOR_UPDATING' }),
        },
      };
    }

    // Docker not answering is not "compose": the healing a compose Conductor
    // does would recreate containers inside a swarm
    const orchestrator = await getDecidedOrchestrator(req.server.docker);

    if (!orchestrator) {
      return { statusCode: 503, body: buildModeUnknownReply() };
    }

    const action = createActions({ docker: req.server.docker })[
      containerAction
    ];

    if (!action) {
      throw new Error(`Unknown action: ${containerAction}`);
    }

    if (containerAction === 'update') {
      // Followed by the UI through GET /containers (data.update) while it runs
      beginUpdate(requestIds);
      // Core Hub on Windows: this Conductor restarts to reach the new Core
      // Hub, once the update is done and has replied, whatever its outcome
      try {
        return await performUpdate(
          req,
          requestIds,
          releaseChannel,
          orchestrator,
        );
      } finally {
        endUpdate();
        if (takeConductorRestart()) {
          rebootConductorAfterReply(
            req,
            process.env.CONDUCTOR_NAME || CONDUCTOR_NAME,
            orchestrator,
          );
        }
      }
    }

    if (containerAction === 'restart') {
      return await performRestart(req, action, requestIds, orchestrator);
    }

    const results = await Promise.allSettled(
      // eslint-disable-next-line functional/prefer-tacit -- keep map's index and array away from action
      requestIds.map(id => action(id)),
    );

    req.log.debug(
      `Container action ${containerAction}: ${JSON.stringify(results)}`,
    );

    return ok({
      success: true,
      data: { containers: toItems(requestIds, results) },
    });
  } catch (error) {
    req.log.error(
      `Error do containers action: ${
        error instanceof Error ? error.message : JSON.stringify(error)
      }`,
    );

    await logDockerReachable(req);

    return failureOutcome(error);
  }
};

const busyDetails = (running: RunningAction): string => {
  if (running.action === STARTUP_HEAL_ACTION) {
    return `Conductor is finishing its startup checks (started at ${running.since}); try again shortly`;
  }
  return isControlOperation(running)
    ? describeControlOperation(running)
    : `"${running.action}" started at ${running.since}; try again when it has finished`;
};

const handler: DoContainersActionHandler = async (req, reply) => {
  const entry = gate.enter(
    { action: req.body.action, ids: req.body.ids || [] },
    () => perform(req),
  );

  if (entry.kind === 'busy') {
    const { running } = entry;
    req.log.warn(
      { running, requested: req.body.action, ids: req.body.ids },
      '[containers-action] refused: a different container action is running',
    );
    reply.header('Retry-After', RETRY_AFTER_SECONDS);
    reply.code(409);
    reply.send({
      success: false,
      error: 'Another container action is in progress',
      details: busyDetails(running),
    });
    return;
  }

  if (entry.kind === 'joined') {
    req.log.info(
      { running: entry.running },
      '[containers-action] same action already running: waiting for its result',
    );
  }

  const outcome = await entry.outcome;
  reply.code(outcome.statusCode);
  reply.send(outcome.body);
};

export default handler;
