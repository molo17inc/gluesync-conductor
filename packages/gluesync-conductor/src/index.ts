import fastify from 'fastify';
import cors from '@fastify/cors';
import Docker from 'dockerode';

import dockerPlugin from './plugins/docker';
import swaggerPlugin from './plugins/swagger';
import gluesyncPlugin from './plugins/gluesync';
import apiBlockerAsUpdatingPlugin, {
  disableUpdateMode,
} from './plugins/apiBlockerAsUpdating';
import restoreBlockerPlugin from './plugins/restoreBlocker';
import localErrorHandlerPlugin from './plugins/localErrorHandler';
import tzFix from './plugins/tzFix';
import fakeErrorInjectorPlugin from './plugins/fakeErrorInjector';

import httpsRedirectMiddleware from './middleware/httpsRedirect';
import { authPlugin } from './security';
import swarmManagerGuardPlugin from './plugins/swarmManagerGuard';

import {
  createFastifyHttpsOptions,
  isSslEnabled,
  logSslInfo,
} from './utils/ssl';

import systemRoutes from './routes/system';
import containerRoutes from './routes/containers';
import agentRoutes from './routes/agents';
import serviceRoutes from './routes/services';
import supportRoutes from './routes/support';

import { getLogger, logFatalAndExit } from './utils/logger';
import autoAdoptServices from './helpers/autoAdoptServices/autoAdoptServices';
import { autoReboot } from './helpers/autoReboot/autoReboot';
import getRootPath from './helpers/getRootPath/getRootPath';
import {
  guardComposeAtStartup,
  runStartupStep,
} from './helpers/composeFile/guardComposeAtStartup/guardComposeAtStartup';
import healConductorConf from './helpers/healConductorConf/healConductorConf';
import syncCollectLogsScripts from './helpers/syncCollectLogsScripts/syncCollectLogsScripts';
import upAdoptedServices from './helpers/upAdoptedServices/upAdoptedServices';
import healProxyErrorPages from './helpers/healProxyErrorPages/healProxyErrorPages';
import watchProxyStartEvents from './helpers/healProxyErrorPages/watchProxyStartEvents';
import reconcileRunningImages from './helpers/composeFile/reconcileRunningImages/reconcileRunningImages';
import runStartupHeals from './helpers/startupHeals/runStartupHeals';
import healCourierInbound from './helpers/healCourierInbound/healCourierInbound';
import healMonitoringGate from './helpers/healMonitoringGate/healMonitoringGate';
import { takeConductorRestart } from './helpers/conductorRestartAfterUpdate/conductorRestartAfterUpdate';
import { findProxyServiceName } from './helpers/healTraefikConf/healTraefikConf';
import { readComposeFile } from './helpers/composeFile/readComposeFile/readComposeFile';
import {
  enterContainerAction,
  healChronosScrapeWhenFree,
  isContainerActionRunning,
  runAsContainerActionWhenFree,
} from './functions/container/doContainersAction/doContainersAction';
import awaitDecidedOrchestrator from './helpers/orchestrator/awaitDecidedOrchestrator/awaitDecidedOrchestrator';
import reconcileSelfImage from './helpers/swarm/reconcileSelfImage/reconcileSelfImage';
import { restoreSelfUpdateConfig } from './helpers/swarm/restoreUpdateConfig/restoreUpdateConfig';
import migrateRoutes from './routes/migrate';
import envRoutes from './routes/env';
import disasterRecoveryRoutes from './routes/disasterRecovery';
import updateChannelsRoutes from './routes/updateChannels';
import backupRestoreRoutes from './routes/backupRestore';
import { loadBackupRestoreConfig } from './helpers/backupRestore/backupRestore.model';
import createRestoreLock from './helpers/backupRestore/restoreLock';
import createBackupRestoreService, {
  type BackupRestoreService,
} from './helpers/backupRestore/backupRestoreService';
import updateModeEmitter from './plugins/updateModeEmitter';
import { startUpdateWatchdog } from './helpers/updateWatchdog/updateWatchdog';
import createPipelineMaintenance, {
  isPipelineMaintenanceEnabled,
} from './helpers/pipelineMaintenance/pipelineMaintenance';
import createCoreHubPipelinesApi from './helpers/pipelineMaintenance/coreHubPipelinesApi';
import createPausedPipelinesStore from './helpers/pipelineMaintenance/pausedPipelinesStore';
import createPipelineResumeWatcher, {
  isResumeOnReconnectEnabled,
  setPipelineResumeWatcher,
} from './helpers/pipelineResumeWatcher/pipelineResumeWatcher';
import { getGluesyncSdkClient } from './gluesyncSdkClient';
import errorHandlerPlugin from './plugins/errorHandlerPlugin';
import installShutdownHandlers from './helpers/installShutdownHandlers/installShutdownHandlers';
import { getContainerEngine } from './helpers/containerRuntime/containerEngine';
import { HELPER_IMAGE_CLI } from './helpers/containerRuntime/helperImages';
import resolveHostBasePath from './helpers/resolveHostBasePath/resolveHostBasePath';

type FastifyServices = {
  docker: Docker;
  gluesyncSdk: any;
};

type FastifyMethods = {
  swagger: (opts?: Readonly<{ yaml?: boolean; transform?: any }>) => any;
};

declare module 'fastify' {
  interface FastifyInstance extends FastifyServices, FastifyMethods {}
}

const port: number = process.env.PORT
  ? Number.parseInt(process.env.PORT, 10)
  : 50000;
const host: string = process.env.HOST || '0.0.0.0';

/*
  We use a Map to hold the watchdog-running boolean.
*/
const watchdogCell = new Map<string, boolean>([['value', false]]);

// Compose only: it edits the compose file and recreates containers
const adoptServicesAtStartup = async (
  docker: Readonly<Docker>,
  logger: Readonly<ReturnType<typeof getLogger>>,
): Promise<void> => {
  const result = await runStartupStep(
    'auto-adopt services',
    autoAdoptServices,
    {
      success: false,
      updatedIds: [] as readonly string[],
      unmatchedIds: [] as readonly string[],
    },
  );

  if (result.success) {
    const { updatedIds, unmatchedIds } = result;

    if (updatedIds.length === 0 && unmatchedIds.length === 0) {
      logger.info(
        'All services already had a Conductor type, no changes applied',
      );
    } else if (updatedIds.length > 0) {
      logger.info(
        `Applied Conductor labels to services: ${updatedIds.join(', ')}`,
      );

      if (unmatchedIds.length > 0) {
        logger.warn(
          `Some services had no Conductor type and did not match agents.json: ${unmatchedIds.join(', ')}`,
        );
      }

      // Start only the adopted/updated services (Linux + Windows)
      await upAdoptedServices(docker, updatedIds);
    } else if (updatedIds.length === 0 && unmatchedIds.length > 0) {
      logger.warn(
        `No services adopted. Unmatched services: ${unmatchedIds.join(', ')}`,
      );
    }
  } else {
    logger.error('Failed to apply Conductor labels at startup');
  }
};

// Compose only. After the adoption above, which rewrites the compose file
// from what it read at its start: this step reads and writes it afterwards.
const healProxyErrorPagesAtStartup = async (
  docker: Readonly<Docker>,
): Promise<void> => {
  await runStartupStep(
    'proxy error pages',
    () => healProxyErrorPages({ reason: 'startup' }),
    undefined,
  );

  // The Courier inbound port 8090 the kits ship (traefik.yml, the proxy's
  // ports, Core Hub's labels): only what is missing is added
  await runStartupStep(
    'courier inbound',
    () => healCourierInbound({ reason: 'startup' }),
    undefined,
  );

  // Grafana and Prometheus behind a Core Hub session, as the kits ship them:
  // only what is missing is added
  await runStartupStep(
    'monitoring gate',
    () => healMonitoringGate({ reason: 'startup' }),
    undefined,
  );

  const proxyServiceName = await runStartupStep(
    'proxy error pages events',
    async () => findProxyServiceName(await readComposeFile({ raw: true })),
    null,
  );

  if (proxyServiceName) {
    watchProxyStartEvents({
      docker,
      proxyServiceName,
      isBusy: isContainerActionRunning,
    });
  }
};

// Everything at startup that rewrites the compose file or recreates services,
// as one container action: the server listens already, and an update started
// by a user must not recreate the same services at the same time (GS-1485).
// The running tags go into the compose file first, so that nothing below
// recreates a service from a tag older than the one it runs.
const healComposeAtStartup = async (
  docker: Readonly<Docker>,
  logger: Readonly<ReturnType<typeof getLogger>>,
): Promise<void> => {
  await runStartupHeals(
    [
      async () => {
        await runStartupStep(
          'compose reconcile',
          () => reconcileRunningImages(docker),
          [],
        );
      },
      () => adoptServicesAtStartup(docker, logger),
      () => healProxyErrorPagesAtStartup(docker),
    ],
    {
      enter: enterContainerAction,
      idleBody: () => ({ success: true as const, data: { containers: [] } }),
      onWait: running =>
        logger.info(
          { running },
          '[startup] a container action is running: the startup checks wait for it',
        ),
    },
  );
};

type DecidedOrchestrator = Awaited<ReturnType<typeof awaitDecidedOrchestrator>>;

const prepareForOrchestrator = async (
  docker: Readonly<Docker>,
  orchestrator: DecidedOrchestrator,
  logger: Readonly<ReturnType<typeof getLogger>>,
): Promise<void> => {
  if (orchestrator?.mode === 'swarm') {
    logger.info(
      '[swarm] swarm mode: not adopting services nor healing the Conductor configuration, the stack file is the source of truth',
    );

    // A self update that Swarm rolled back leaves the stack file on the bad image
    if (orchestrator.isManager) {
      await reconcileSelfImage(docker, orchestrator);

      // After a self update the rollback settings are still on the service:
      // back to its own once Swarm calls the update good, in the background
      restoreSelfUpdateConfig(
        docker,
        `${orchestrator.namespace}_${orchestrator.selfService}`,
      ).catch(() => undefined);
    }
  } else if (!orchestrator) {
    logger.warn(
      '[orchestrator] Docker did not answer, so compose or swarm is unknown: not adopting services nor healing the Conductor configuration',
    );
  } else {
    await healComposeAtStartup(docker, logger);
    // The Chronos dashboard of the molo17/grafana image needs Prometheus to
    // scrape Chronos, and kits installed before Chronos had /metrics do not.
    // Not awaited and after the startup gate: Chronos, just started, may take
    // a few tries to answer, and probing it must not keep an update the user
    // starts waiting. The change of prometheus.yml and the Prometheus restart
    // take the container-action lock, so they never overlap an update.
    runStartupStep(
      'chronos scrape',
      () => healChronosScrapeWhenFree(),
      undefined,
    ).catch(() => undefined);
  }
};

const syncCollectLogsAtStartup = async (
  logger: Readonly<ReturnType<typeof getLogger>>,
): Promise<void> => {
  const syncResult = await syncCollectLogsScripts();

  if (syncResult.synced) {
    logger.info('[collect-logs-sync] script synced to root folder');
  } else if (syncResult.success) {
    logger.info('[collect-logs-sync] already up to date');
  } else {
    logger.warn('[collect-logs-sync] sync failed');
  }
};

const healConductorAtStartup = async (
  logger: Readonly<ReturnType<typeof getLogger>>,
): Promise<void> => {
  const rebootNeeded = await runStartupStep(
    'conductor-healer',
    healConductorConf,
    false,
  );
  const verdict = rebootNeeded ? 'reboot needed to heal' : 'nothing to heal';

  logger.info(`[conductor-healer] ${verdict}`);

  // Windows: the Courier heal recreated Core Hub, which this Conductor reaches
  // only once restarted (Windows NAT keeps the old DNS answer)
  const reachRecreatedCoreHub = takeConductorRestart();

  if (reachRecreatedCoreHub) {
    logger.info(
      '[courier-inbound] restarting the Conductor to reach the recreated Core Hub',
    );
  }

  const helperImageWindows = process.env.HELPER_IMAGE_BASE || '';

  if (rebootNeeded || reachRecreatedCoreHub) {
    const shouldUseWindows =
      process.env.IS_WINDOWS?.toLowerCase() === 'true' || false;

    // Not awaited: the reboot replaces this very process. A failure must not
    // become an unhandled rejection, which exits the process.
    autoReboot({
      hostProjectDir: getRootPath({ basePath: process.env.BASE_PATH }),
      serviceName: 'gluesync-conductor',
      helperImage: shouldUseWindows ? helperImageWindows : HELPER_IMAGE_CLI,
      log: msg => logger.info({ msg }, '[conductor-healer] self-heal log'),
    }).catch((error: unknown) => {
      logger.error({ error }, '[conductor-healer] self-heal reboot failed');
    });
  }
};

// Pipelines an update left in maintenance mode (their list is on disk) are
// resumed as soon as Core Hub is back: at start, at every handshake of the
// module link and when an update ends, under the same lock as an update, with
// no deadline (GS-1567). Not on a Swarm worker: only the manager updates.
const WATCHER_RESUME_ATTEMPT_MS = 30_000;

const resumePipelinesAtStartup = (orchestrator: DecidedOrchestrator): void => {
  const updates =
    orchestrator?.mode === 'compose' ||
    (orchestrator?.mode === 'swarm' && orchestrator.isManager);

  if (!updates || !isPipelineMaintenanceEnabled()) {
    return;
  }

  const store = createPausedPipelinesStore();
  const api = createCoreHubPipelinesApi();
  // Each attempt of the watcher is short: the watcher itself tries again
  const maintenance = createPipelineMaintenance({
    api,
    store,
    resumeTimeoutMs: WATCHER_RESUME_ATTEMPT_MS,
  });
  const sdk = getGluesyncSdkClient(getLogger());

  // Waits for the lock: an update that runs resumes its own pipelines, and
  // what it leaves is taken right after it
  const resumeExclusively = async () => {
    const outcome = await runAsContainerActionWhenFree('resume-pipelines', () =>
      maintenance.resume(),
    );
    return {
      resumed: outcome.resumed,
      notResumed: outcome.notResumed.map(n => n.id),
    };
  };

  const watcher = createPipelineResumeWatcher({
    hasPausedPipelines: async () =>
      ((await store.read())?.pipelineIds.length ?? 0) > 0,
    isCoreHubConnected: () => sdk.isInitialized && sdk.token !== null,
    onCoreHubConnected: listener => sdk.onConnected(listener),
    resumeExclusively,
    resumeOnReconnect: isResumeOnReconnectEnabled(),
  });
  setPipelineResumeWatcher(watcher);
  watcher.start();
};

// What runs once the server listens: adoption and healing depend on the mode
const runPostListenStartup = async (
  docker: Readonly<Docker>,
  logger: Readonly<ReturnType<typeof getLogger>>,
  onOrchestratorReady?: (orchestrator: DecidedOrchestrator) => Promise<void>,
): Promise<void> => {
  // Docker or Podman, rootful or rootless: asked once here, so it is in the log
  // of every report
  const engine = await getContainerEngine(docker);

  if (engine) {
    logger.info({ engine }, '[container-engine] container engine detected');
  }

  // Both modes: DKR_COMPOSE_FILE is the compose file or the stack file, and
  // either is read and rewritten below (and on every request), so a damaged one
  // is restored from its last-good copy before anything touches it
  await guardComposeAtStartup();

  // Docker can still be starting: the healing below only suits compose, so it
  // waits (bounded) until the mode is known instead of guessing
  const orchestrator = await awaitDecidedOrchestrator(docker);

  await prepareForOrchestrator(docker, orchestrator, logger);
  resumePipelinesAtStartup(orchestrator);
  if (onOrchestratorReady) {
    await onOrchestratorReady(orchestrator);
  }
  await syncCollectLogsAtStartup(logger);

  if (orchestrator?.mode === 'compose') {
    await healConductorAtStartup(logger);
  }
};

const startServer = async (): Promise<void> => {
  const serverOptions = createFastifyHttpsOptions();
  const server = fastify(serverOptions);

  // Swarm and `docker stop` send SIGTERM and kill the process after the grace period
  installShutdownHandlers(server, code => process.exit(code));
  const isWindows = process.env.IS_WINDOWS?.toLowerCase() === 'true';

  // Register TZ fix FIRST (so later plugins/routes see the normalized TZ for windows).
  if (isWindows) {
    await server.register(tzFix, {
      fallbackIana: undefined,
      log: true,
    });
  }

  const logger = getLogger();

  logSslInfo();
  httpsRedirectMiddleware(server);

  // Register error handler plugin so every error follows ErrorResponse structure
  await server.register(errorHandlerPlugin);

  // Register CORS before routes
  await server.register(cors, {
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });

  // A full disk or a corrupt compose file thrown out of any route gets its diagnosis
  await server.register(localErrorHandlerPlugin);

  // Register Swagger plugins first
  await server.register(swaggerPlugin);

  // Register Docker plugin
  await server.register(dockerPlugin);

  // Before any route, healer or adoption reads BASE_PATH: a kit started by hand
  // has `.`, which the daemon would resolve against this container's own cwd
  await resolveHostBasePath(server.docker);

  // Register Gluesync plugin
  await server.register(gluesyncPlugin);

  // Register auth plugin (after gluesync so CoreHub URL is available, before routes)
  await server.register(authPlugin);

  // On a swarm worker every route but /health and the docs answers 503
  await server.register(swarmManagerGuardPlugin);

  // Dedicated restore blocker backed by <rootPath>/.restore-lock.json
  // (intentionally separate from apiBlockerAsUpdating so it never triggers
  // the update self-reboot watchdog and blocks POST /containers with 503).
  const restoreRootPath = getRootPath({ basePath: process.env.BASE_PATH });
  const restoreLockManager = createRestoreLock(restoreRootPath, { logger });
  await server.register(restoreBlockerPlugin, {
    lockManager: restoreLockManager,
  });

  // Register api blocker when updating plugin, routes after this will be blocked when updating
  await server.register(apiBlockerAsUpdatingPlugin, {
    statusCode: 503,
    message: 'Conductor is updating. Try again later',
    bypassPaths: ['/containers', '/collect-logs'],
    bypassMethods: ['POST'],
  });

  // DEBUG ONLY: fake OTA failures and available updates so the UI can be tried. Not registered unless
  // GLUESYNC_FAKE_ERROR is set (see plugins/fakeErrorInjector.ts).
  if (process.env.GLUESYNC_FAKE_ERROR) {
    await server.register(fakeErrorInjectorPlugin);
  }

  // Register route modules
  const onUpdateEnabled = async (): Promise<void> => {
    if (watchdogCell.get('value') ?? false) {
      getLogger().info(
        '[watchdog] watchdog already running, ignoring duplicate updateModeEnabled event',
      );
      return;
    }

    watchdogCell.set('value', true);

    getLogger().info(
      '[watchdog] update mode enabled event received — starting watchdog',
    );

    try {
      const result = await startUpdateWatchdog(server.docker, {
        serviceName: process.env.CONDUCTOR_NAME || 'gluesync-conductor',
        helperImageOrName: process.env.HELPER_IMAGE_BASE || undefined,
        pollIntervalMs: 5000,
        timeoutMs: 5 * 60 * 1000,
        updateModeGraceMs: 45_000,
        recoveryFunction: async (serviceName: string) => {
          try {
            await autoReboot({
              hostProjectDir: getRootPath({ basePath: process.env.BASE_PATH }),
              serviceName,
              helperImage:
                process.env.IS_WINDOWS?.toLowerCase() === 'true'
                  ? process.env.HELPER_IMAGE_BASE || ''
                  : HELPER_IMAGE_CLI,
              log: msg => getLogger().info({ msg }, '[watchdog-recovery]'),
            });
            return true;
          } catch (error) {
            getLogger().error(
              { error },
              '[watchdog-recovery] autoReboot failed',
            );
            return false;
          }
        },
      });

      if (result.ok) {
        getLogger().info(
          { reason: result.reason },
          '[watchdog] service healthy or recovered — disabling update mode',
        );
        disableUpdateMode();
      } else {
        getLogger().error(
          { reason: result.reason },
          '[watchdog] watchdog failed/timed out — disabling update mode to avoid permanent lock',
        );
        disableUpdateMode();
      }
    } catch (error) {
      getLogger().error({ error }, '[watchdog] unexpected error');
      disableUpdateMode();
    } finally {
      watchdogCell.set('value', false);
    }
  };

  const onUpdateDisabled = (): void => {
    getLogger().info('[watchdog] update mode disabled event received');
  };

  updateModeEmitter.on('updateModeEnabled', onUpdateEnabled);
  updateModeEmitter.on('updateModeDisabled', onUpdateDisabled);

  // Remove listeners on server close to avoid leaks
  server.addHook('onClose', (_instance, done) => {
    updateModeEmitter.off('updateModeEnabled', onUpdateEnabled);
    updateModeEmitter.off('updateModeDisabled', onUpdateDisabled);
    done();
  });

  await server.register(systemRoutes);
  await server.register(serviceRoutes);
  await server.register(containerRoutes);
  await server.register(agentRoutes);
  await server.register(supportRoutes);
  await server.register(migrateRoutes);
  await server.register(envRoutes);
  await server.register(disasterRecoveryRoutes);
  await server.register(updateChannelsRoutes);

  const backupRestoreServiceCell = new Map<'current', BackupRestoreService>([
    [
      'current',
      createBackupRestoreService({
        docker: server.docker,
        config: loadBackupRestoreConfig(restoreRootPath),
        lockManager: restoreLockManager,
        isContainerActionRunning,
        logger,
      }),
    ],
  ]);

  await server.register(backupRestoreRoutes, {
    getStatus: () => {
      const current = backupRestoreServiceCell.get('current');
      if (!current) {
        throw new Error('Backup restore service not initialized');
      }
      return current.getStatus();
    },
  });

  server.addHook('onClose', (_instance, done) => {
    backupRestoreServiceCell.get('current')?.stop();
    done();
  });

  await server.ready();
  await server.listen({ host, port });

  const protocol = isSslEnabled() ? 'https' : 'http';
  logger.info(
    `Swagger UI is available at ${protocol}://${host === '0.0.0.0' ? 'localhost' : host}:${port}/docs`,
  );
  logger.info(
    `OpenAPI JSON available at ${protocol}://${host === '0.0.0.0' ? 'localhost' : host}:${port}/openapi.json`,
  );
  logger.info(`Gluesync Conductor server started on port ${port}`);

  await runPostListenStartup(server.docker, logger, async orchestrator => {
    backupRestoreServiceCell.get('current')?.stop();
    const service = createBackupRestoreService({
      docker: server.docker,
      config: loadBackupRestoreConfig(restoreRootPath),
      orchestrator: orchestrator ?? undefined,
      lockManager: restoreLockManager,
      isContainerActionRunning,
      logger,
    });
    backupRestoreServiceCell.set('current', service);
    await service.start();
  });
};

// Handle unhandled rejections
process.on('unhandledRejection', (error: unknown) => {
  logFatalAndExit('Unhandled Promise Rejection', error);
});

// Handle uncaught exceptions
process.on('uncaughtException', (error: unknown) => {
  logFatalAndExit('Uncaught Exception', error);
});

// Start the fastify server
startServer().catch((error: unknown) => {
  logFatalAndExit('Failed to start server', error);
});
