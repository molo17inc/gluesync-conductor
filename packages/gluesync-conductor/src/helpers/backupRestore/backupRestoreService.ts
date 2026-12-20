import { hostname } from 'node:os';
import type Docker from 'dockerode';
import type { Logger } from 'pino';

import { getLogger } from '../../utils/logger';
import { getManagedEnvironment } from '../containerRuntime/managedEnvironment';
import type { Orchestrator } from '../orchestrator/getOrchestrator/getOrchestrator.model';
import {
  CLI_EXIT_CODES,
  type BackupRestoreConfig,
  type BackupRestoreStatusSnapshot,
  type ClaimRestoreResponse,
  type LastRestoreSummary,
  type RestorePhase,
  type SupervisorCommand,
  type SupervisorKind,
} from './backupRestore.model';
import createCrashLoopWatchdog, {
  checkFreeDiskSpace,
  type CrashSample,
} from './crashLoopWatchdog';
import { isRestoreBlockingActive } from './restoreBlocker';
import createRestoreLock, { type RestoreLockManager } from './restoreLock';
import {
  runContainerRestore,
  runSwarmRestore,
  validateRecoveryKeyFile,
  type ExecuteRestoreResult,
} from './restoreRunner';
import createSupervisorClient, {
  computeJitteredPollDelayMs,
  SupervisorAuthError,
  SupervisorRateLimitError,
  type SupervisorClient,
} from './supervisorClient';

// eslint-disable-next-line functional/no-mixed-types -- config and callbacks
export type BackupRestoreServiceDeps = Readonly<{
  docker: Readonly<Docker>;
  config: BackupRestoreConfig;
  orchestrator?: Orchestrator;
  conductorVersion?: string | null;
  lockManager?: RestoreLockManager;
  supervisorClient?: SupervisorClient;
  isContainerActionRunning?: () => boolean;
  drainPipelines?: () => Promise<void>;
  logger?: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
}>;

export type BackupRestoreService = Readonly<{
  start: () => Promise<void>;
  stop: () => void;
  getStatus: () => Promise<BackupRestoreStatusSnapshot>;
  pollOnce: () => Promise<void>;
  sendHeartbeatOnce: () => Promise<void>;
  evaluateCrashSample: (sample: CrashSample) => Promise<boolean>;
  executePreUpgradeRollback: (
    params: Readonly<{
      preUpgradeBackupId: string;
      updateRunId?: string | null;
      previousImage?: string | null;
    }>,
  ) => Promise<ExecuteRestoreResult>;
}>;

const inspectCoreHubAndChronosState = async (
  docker: Readonly<Docker>,
): Promise<
  Readonly<{
    coreHubState: 'running' | 'stopped' | 'restarting' | 'missing' | 'unknown';
    chronosState: 'running' | 'stopped' | 'restarting' | 'missing' | 'unknown';
    exitCode: number | null;
    oomKilled: boolean;
    errorMessage: string | null;
  }>
> => {
  try {
    const containers = await docker.listContainers({ all: true });
    const coreHub = containers.find(
      c =>
        c.Labels?.['com.molo17.conductor.type'] === 'core-hub' ||
        c.Names.some(n => /core-?hub/i.test(n)),
    );
    const chronos = containers.find(
      c =>
        c.Labels?.['com.molo17.conductor.type'] === 'chronos' ||
        c.Names.some(n => /chronos/i.test(n)),
    );

    const mapState = (
      state: string | undefined,
    ): 'running' | 'stopped' | 'restarting' | 'missing' => {
      if (!state) {
        return 'missing';
      }
      if (state === 'running') {
        return 'running';
      }
      if (state === 'restarting') {
        return 'restarting';
      }
      return 'stopped';
    };

    if (!coreHub) {
      return {
        coreHubState: 'missing',
        chronosState: mapState(chronos?.State),
        exitCode: null,
        oomKilled: false,
        errorMessage: null,
      };
    }

    const inspected = await docker
      .getContainer(coreHub.Id)
      .inspect()
      .catch(() => null);
    return {
      coreHubState: mapState(coreHub.State),
      chronosState: mapState(chronos?.State),
      exitCode: inspected?.State?.ExitCode ?? null,
      oomKilled: Boolean(inspected?.State?.OOMKilled),
      errorMessage:
        inspected?.State?.Error && inspected.State.Error.length > 0
          ? inspected.State.Error
          : null,
    };
  } catch {
    return {
      coreHubState: 'unknown',
      chronosState: 'unknown',
      exitCode: null,
      oomKilled: false,
      errorMessage: null,
    };
  }
};

/**
 * Coordinates Phase 4 Conductor Database Vault restore:
 * - Startup stale-lock recovery on `<rootPath>/.restore-lock.json`
 * - Oneglue `/supervisor/v1/*` enrollment, heartbeats, and jittered 15–30s polling
 * - Flow A (operator-approved command claim & restore)
 * - Flow B (opt-in classified crash-loop auto-restore with disk check & breaker)
 * - Flow C (pre-upgrade rollback via `POST /supervisor/v1/restore-runs/rollback`)
 * - Read-only status snapshot for `GET /backup-restore/status`
 */
const createBackupRestoreService = (
  deps: BackupRestoreServiceDeps,
): BackupRestoreService => {
  const { config, docker } = deps;
  const logger = deps.logger ?? getLogger();
  const lockManager =
    deps.lockManager ?? createRestoreLock(config.rootPath, { logger });
  const supervisorClient =
    deps.supervisorClient ??
    createSupervisorClient({
      baseUrl: config.oneglueApiUrl,
      tokenFile: config.supervisorTokenFile,
      enrollmentTokenFile: config.enrollmentTokenFile,
      isWindows: config.isWindows,
      logger,
    });
  const watchdog = createCrashLoopWatchdog({
    minCrashRestarts: config.minCrashRestarts,
    crashWindowSec: config.crashWindowSec,
    cooldownSec: config.cooldownSec,
    maxAutoRestoresPer24h: config.maxAutoRestoresPer24h,
  });

  const phaseCell = new Map<'value', RestorePhase>([['value', 'idle']]);
  const lastRunCell = new Map<'value', LastRestoreSummary | null>([
    ['value', null],
  ]);
  const timersCell = new Map<
    'poll' | 'heartbeat',
    ReturnType<typeof setTimeout> | null
  >([
    ['poll', null],
    ['heartbeat', null],
  ]);
  const stoppedCell = new Map<'value', boolean>([['value', false]]);
  const supervisorKindCell = new Map<'value', SupervisorKind>([
    [
      'value',
      deps.orchestrator?.mode === 'swarm'
        ? 'conductor-swarm'
        : 'conductor-docker',
    ],
  ]);

  const executeClaimedRestore = async (
    claimed: ClaimRestoreResponse,
    overrideImage?: string | null,
  ): Promise<ExecuteRestoreResult> => {
    const runnerParams = {
      runId: claimed.runId,
      downloadUrl: claimed.downloadUrl,
      recoveryKeyFile: config.recoveryKeyFile,
      isWindows: config.isWindows,
      expectedKeyId: claimed.expectedKeyId,
      expectedSiteId: claimed.expectedSiteId,
      minCreatedAt: claimed.minCreatedAt,
      expectedVersion: claimed.expectedVersion,
      restoreChronos: claimed.restoreChronos,
      failOnStackError: claimed.failOnStackError,
      overrideImage: overrideImage ?? null,
      keepAsideCopies: config.keepAsideCopies,
      containerTimeoutMs: config.containerTimeoutMs,
      stabilityWindowMs: config.stabilityWindowMs,
      drainPipelines: deps.drainPipelines,
      onPhaseChange: (phase: RestorePhase) => {
        phaseCell.set('value', phase);
      },
    };

    try {
      const result =
        deps.orchestrator?.mode === 'swarm'
          ? await runSwarmRestore(
              docker,
              deps.orchestrator,
              lockManager,
              runnerParams,
              logger,
            )
          : await runContainerRestore(
              docker,
              lockManager,
              runnerParams,
              logger,
            );

      watchdog.recordRestoreOutcome(result.report.exitCode, result.report.ok);
      phaseCell.set('value', 'reporting');

      const status = result.report.ok ? 'succeeded' : 'failed';
      await supervisorClient
        .completeRestoreRun(claimed.runId, {
          status,
          report: result.report,
          durationMs: result.durationMs,
          errorMessage: result.report.errorMessage ?? null,
        })
        .catch((error: unknown) => {
          logger.error(
            { error, runId: claimed.runId },
            '[backup-restore] failed to report restore completion to Oneglue',
          );
        });

      lastRunCell.set('value', {
        runId: claimed.runId,
        status,
        completedAt: new Date().toISOString(),
        exitCode: result.report.exitCode,
        errorCode: result.report.errorCode ?? null,
        chronosRestored: Boolean(result.report.chronosRestored),
        stackErrorsCount: result.report.stackErrors?.length ?? 0,
        resyncCount: result.report.resync?.length ?? 0,
      });

      phaseCell.set('value', 'idle');
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      phaseCell.set('value', 'failed');
      const fallbackReport = {
        ok: false,
        mode: 'restore',
        exitCode: CLI_EXIT_CODES.EXIT_FAILURE,
        errorCode: 'RUNNER_ERROR',
        errorMessage: msg,
        chronosRestored: false,
        stackErrors: [],
        resync: [],
        warnings: [],
      };
      await supervisorClient
        .completeRestoreRun(claimed.runId, {
          status: 'failed',
          report: fallbackReport,
          durationMs: 0,
          errorMessage: msg,
        })
        .catch(() => undefined);

      lastRunCell.set('value', {
        runId: claimed.runId,
        status: 'failed',
        completedAt: new Date().toISOString(),
        exitCode: CLI_EXIT_CODES.EXIT_FAILURE,
        errorCode: 'RUNNER_ERROR',
        chronosRestored: false,
        stackErrorsCount: 0,
        resyncCount: 0,
      });
      phaseCell.set('value', 'idle');
      throw error;
    }
  };

  const handleCommand = async (command: SupervisorCommand): Promise<void> => {
    logger.info(
      { runId: command.runId, backupId: command.backupId },
      '[backup-restore] claiming operator-approved restore command',
    );
    phaseCell.set('value', 'claiming');
    const claimed = await supervisorClient.claimRestoreRun(command.runId);
    await executeClaimedRestore(claimed, command.overrideImage);
  };

  const sendHeartbeatOnce = async (): Promise<void> => {
    if (!config.enabled || !config.oneglueApiUrl) {
      return;
    }
    if (!(await supervisorClient.hasSupervisorToken())) {
      return;
    }
    const [state, keyCheck, diskCheck, activeLock] = await Promise.all([
      inspectCoreHubAndChronosState(docker),
      validateRecoveryKeyFile(config.recoveryKeyFile, config.isWindows),
      checkFreeDiskSpace(config.rootPath, 0),
      lockManager.read(),
    ]);

    await supervisorClient.sendHeartbeat({
      supervisorKind: supervisorKindCell.get('value') ?? 'conductor-docker',
      conductorVersion: deps.conductorVersion ?? null,
      coreHubState: state.coreHubState,
      chronosState: state.chronosState,
      exitCode: state.exitCode,
      restarts: watchdog.getRestartsInWindow(),
      keyFileReady: keyCheck.ready,
      freeDiskBytes: diskCheck.freeBytes,
      restorePhase: phaseCell.get('value') ?? 'idle',
      activeRunId: activeLock?.runId ?? null,
    });
  };

  const pollOnce = async (): Promise<void> => {
    if (!config.enabled || !config.oneglueApiUrl) {
      return;
    }
    if (isRestoreBlockingActive() || (await lockManager.isLocked())) {
      return;
    }
    if (!(await supervisorClient.hasSupervisorToken())) {
      return;
    }
    const command = await supervisorClient.pollNextCommand();
    if (command) {
      await handleCommand(command);
    }
  };

  const evaluateCrashSample = async (sample: CrashSample): Promise<boolean> => {
    const [keyCheck, diskCheck] = await Promise.all([
      validateRecoveryKeyFile(config.recoveryKeyFile, config.isWindows),
      checkFreeDiskSpace(config.rootPath, 0),
    ]);
    const updateOrRestoreActive =
      isRestoreBlockingActive() ||
      (await lockManager.isLocked()) ||
      Boolean(deps.isContainerActionRunning?.());

    const evaluation = watchdog.recordCrashAndEvaluate(sample, {
      autoRestoreEnabled: config.enabled && config.autoRestoreEnabled,
      keyFileReady: keyCheck.ready,
      updateOrRestoreActive,
      diskSpaceOk: diskCheck.ok,
      diskSpaceReason: diskCheck.reason,
    });

    if (!evaluation.shouldRequestAutoRestore) {
      logger.debug(
        {
          category: evaluation.classification.category,
          restartsInWindow: evaluation.restartsInWindow,
          blockedReason: evaluation.blockedReason,
        },
        '[backup-restore] Flow B auto-restore not triggered',
      );
      return false;
    }

    if (!(await supervisorClient.hasSupervisorToken())) {
      return false;
    }

    watchdog.recordAutoRestoreAttempt();
    const claimed = await supervisorClient.requestAutoRestore({
      reason: evaluation.classification.reason,
      restarts: evaluation.restartsInWindow,
      lastExitCode: sample.exitCode,
      freeDiskBytes: diskCheck.freeBytes,
    });
    if (!claimed) {
      return false;
    }

    await executeClaimedRestore(claimed);
    return true;
  };

  const executePreUpgradeRollback: BackupRestoreService['executePreUpgradeRollback'] =
    async params => {
      logger.info(
        {
          preUpgradeBackupId: params.preUpgradeBackupId,
          updateRunId: params.updateRunId,
        },
        '[backup-restore] requesting Flow C pre-upgrade rollback from Oneglue',
      );
      phaseCell.set('value', 'claiming');
      const claimed = await supervisorClient.requestRollbackRestore({
        preUpgradeBackupId: params.preUpgradeBackupId,
        updateRunId: params.updateRunId ?? null,
      });
      return executeClaimedRestore(claimed, params.previousImage ?? null);
    };

  const scheduleNextPoll = (overrideDelayMs?: number): void => {
    if (stoppedCell.get('value')) {
      return;
    }
    const delayMs =
      overrideDelayMs ??
      computeJitteredPollDelayMs(config.pollMinMs, config.pollMaxMs);
    const timer = setTimeout(() => {
      pollOnce()
        .then(() => {
          scheduleNextPoll();
        })
        .catch((error: unknown) => {
          if (error instanceof SupervisorRateLimitError) {
            logger.warn(
              { retryAfterMs: error.retryAfterMs },
              '[backup-restore] poll rate-limited; backing off',
            );
            scheduleNextPoll(error.retryAfterMs);
            return;
          }
          if (error instanceof SupervisorAuthError) {
            logger.warn(
              { statusCode: error.statusCode },
              '[backup-restore] supervisor token rejected; backing off poll',
            );
            scheduleNextPoll(Math.max(config.pollMaxMs * 2, 60_000));
            return;
          }
          logger.warn(
            { error: error instanceof Error ? error.message : String(error) },
            '[backup-restore] command poll failed',
          );
          scheduleNextPoll();
        });
    }, delayMs);
    timer.unref();
    timersCell.set('poll', timer);
  };

  const scheduleHeartbeat = (): void => {
    if (stoppedCell.get('value')) {
      return;
    }
    const timer = setTimeout(() => {
      sendHeartbeatOnce()
        .catch((error: unknown) => {
          logger.debug(
            { error: error instanceof Error ? error.message : String(error) },
            '[backup-restore] heartbeat failed',
          );
        })
        .finally(() => {
          scheduleHeartbeat();
        });
    }, config.heartbeatIntervalMs);
    timer.unref();
    timersCell.set('heartbeat', timer);
  };

  const start = async (): Promise<void> => {
    stoppedCell.set('value', false);

    // Always run stale-lock recovery on startup so a crashed Conductor never
    // leaves .restore-lock.json blocking requests forever.
    await lockManager.recoverStaleLock({
      staleMs: config.lockStaleMs,
      isContainerRunning: async containerId => {
        try {
          const inspected = await docker.getContainer(containerId).inspect();
          return Boolean(inspected.State?.Running);
        } catch {
          return false;
        }
      },
      cleanupContainer: async containerId => {
        await docker.getContainer(containerId).remove({ force: true });
      },
      isSwarmServiceActive: async serviceId => {
        try {
          await docker.getService(serviceId).inspect();
          return true;
        } catch {
          return false;
        }
      },
      cleanupSwarmService: async serviceId => {
        await docker.getService(serviceId).remove();
      },
      logger,
    });

    if (!config.enabled || !config.oneglueApiUrl) {
      logger.info(
        '[backup-restore] supervisor loop disabled (BACKUP_RESTORE_ENABLED!=true or ONEGLUE_API_URL unset)',
      );
      return;
    }

    const detectedEnv = await getManagedEnvironment(docker).catch(
      () => undefined,
    );
    if (detectedEnv) {
      supervisorKindCell.set('value', detectedEnv);
    }

    await supervisorClient
      .enrollFromFileIfNeeded({
        supervisorKind: supervisorKindCell.get('value') ?? 'conductor-docker',
        conductorVersion: deps.conductorVersion ?? null,
        hostname: hostname(),
      })
      .catch((error: unknown) => {
        logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          '[backup-restore] one-time enrollment failed',
        );
      });

    scheduleHeartbeat();
    scheduleNextPoll();
  };

  const stop = (): void => {
    stoppedCell.set('value', true);
    const pollTimer = timersCell.get('poll');
    if (pollTimer) {
      clearTimeout(pollTimer);
      timersCell.set('poll', null);
    }
    const hbTimer = timersCell.get('heartbeat');
    if (hbTimer) {
      clearTimeout(hbTimer);
      timersCell.set('heartbeat', null);
    }
  };

  const getStatus = async (): Promise<BackupRestoreStatusSnapshot> => {
    const [enrolled, keyCheck, diskLock] = await Promise.all([
      supervisorClient.hasSupervisorToken().catch(() => false),
      validateRecoveryKeyFile(config.recoveryKeyFile, config.isWindows),
      lockManager.read().catch(() => null),
    ]);
    return {
      enabled: config.enabled,
      enrolled,
      autoRestoreEnabled: config.enabled && config.autoRestoreEnabled,
      phase: diskLock?.phase ?? phaseCell.get('value') ?? 'idle',
      lockActive: isRestoreBlockingActive() || diskLock !== null,
      activeRunId: diskLock?.runId ?? null,
      lockStartedAt: diskLock?.startedAt ?? null,
      keyFileReady: keyCheck.ready,
      circuitBreaker: watchdog.getCircuitBreakerState(),
      lastRun: lastRunCell.get('value') ?? null,
    };
  };

  return {
    start,
    stop,
    getStatus,
    pollOnce,
    sendHeartbeatOnce,
    evaluateCrashSample,
    executePreUpgradeRollback,
  };
};

export default createBackupRestoreService;
