import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';

import {
  isAllowedDuringRestore,
  resolveActiveRestore,
} from '../helpers/backupRestore/restoreBlocker';
import type { RestoreLockManager } from '../helpers/backupRestore/restoreLock';

export type RestoreBlockerOptions = Readonly<{
  statusCode?: number;
  message?: string;
  lockManager?: Pick<RestoreLockManager, 'read'>;
}>;

/**
 * Dedicated Fastify `onRequest` hook for Database Vault restore exclusivity.
 *
 * Intentionally separate from `apiBlockerAsUpdating` (which triggers
 * `startUpdateWatchdog` self-reboot and bypasses `POST /containers`).
 * Blocks `POST /containers`, update routes, and all other mutating routes with
 * `503` while allowing `GET /health` and `GET /backup-restore/status`.
 */
const restoreBlockerPlugin = (
  fastify: Readonly<FastifyInstance>,
  opts: RestoreBlockerOptions,
  done: (err?: Readonly<Error>) => void,
): void => {
  const statusCode = opts.statusCode ?? 503;
  const message =
    opts.message ??
    'Database Vault restore is in progress. Try again once the restore completes.';

  fastify.addHook('onRequest', async (req, reply) => {
    const active = await resolveActiveRestore(opts.lockManager);
    if (!active) {
      return undefined;
    }

    if (isAllowedDuringRestore(req.method, req.url)) {
      return undefined;
    }

    return reply
      .header('Retry-After', '30')
      .code(statusCode)
      .send({
        success: false,
        error: 'Database Vault restore in progress',
        message,
        restore: {
          runId: active.runId,
          phase: active.phase,
          startedAt: active.startedAt,
        },
      });
  });

  done();
};

export default fp(restoreBlockerPlugin, {
  name: 'restore-blocker',
  encapsulate: false,
});
