import type { FastifyInstance } from 'fastify';
import type Docker from 'dockerode';
import type { Logger } from 'pino';

import restoreBlockerPlugin from '../../plugins/restoreBlocker';
import backupRestoreRoutes from '../../routes/backupRestore';
import type { Orchestrator } from '../orchestrator/getOrchestrator/getOrchestrator.model';
import { loadBackupRestoreConfig } from './backupRestore.model';
import createRestoreLock from './restoreLock';
import createBackupRestoreService, {
  type BackupRestoreService,
} from './backupRestoreService';

// eslint-disable-next-line functional/no-mixed-types -- config and callbacks
export type SetupBackupRestoreOptions = Readonly<{
  docker: Readonly<Docker>;
  rootPath: string;
  isContainerActionRunning: () => boolean;
  logger: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
}>;

export type BackupRestoreHandle = Readonly<{
  startForOrchestrator: (
    orchestrator: Orchestrator | null | undefined,
  ) => Promise<void>;
  stop: () => void;
}>;

/**
 * Registers the dedicated `restoreBlocker` plugin (backed by
 * `<rootPath>/.restore-lock.json`), the read-only `GET /backup-restore/status`
 * route, and the `onClose` shutdown hook on `server`.
 */
const setupBackupRestore = async (
  server: Readonly<FastifyInstance>,
  options: SetupBackupRestoreOptions,
): Promise<BackupRestoreHandle> => {
  const { docker, rootPath, isContainerActionRunning, logger } = options;
  const lockManager = createRestoreLock(rootPath, { logger });

  await server.register(restoreBlockerPlugin, { lockManager });

  const serviceCell = new Map<'current', BackupRestoreService>([
    [
      'current',
      createBackupRestoreService({
        docker,
        config: loadBackupRestoreConfig(rootPath),
        lockManager,
        isContainerActionRunning,
        logger,
      }),
    ],
  ]);

  await server.register(backupRestoreRoutes, {
    getStatus: () => {
      const current = serviceCell.get('current');
      if (!current) {
        throw new Error('Backup restore service not initialized');
      }
      return current.getStatus();
    },
  });

  const stop = (): void => {
    serviceCell.get('current')?.stop();
  };

  server.addHook('onClose', (_instance, done) => {
    stop();
    done();
  });

  const startForOrchestrator = async (
    orchestrator: Orchestrator | null | undefined,
  ): Promise<void> => {
    stop();
    const service = createBackupRestoreService({
      docker,
      config: loadBackupRestoreConfig(rootPath),
      orchestrator: orchestrator ?? undefined,
      lockManager,
      isContainerActionRunning,
      logger,
    });
    serviceCell.set('current', service);
    await service.start();
  };

  return { startForOrchestrator, stop };
};

export default setupBackupRestore;
