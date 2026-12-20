import type { FastifyInstance } from 'fastify';

import type { BackupRestoreStatusSnapshot } from '../helpers/backupRestore/backupRestore.model';

export type BackupRestoreRouteOptions = Readonly<{
  getStatus: () => Promise<BackupRestoreStatusSnapshot>;
}>;

/**
 * Local HTTP surface for Phase 4 Database Vault restore: read-only
 * `GET /backup-restore/status` only.
 *
 * No local HTTP POST trigger routes are registered because Core Hub JWT
 * introspection is unavailable when Core Hub is down; restore triggers arrive
 * out-of-band via Oneglue `/supervisor/v1/*`.
 */
const backupRestoreRoutes = async (
  fastify: Readonly<FastifyInstance>,
  opts: BackupRestoreRouteOptions,
): Promise<void> => {
  fastify.get('/backup-restore/status', {
    schema: {
      tags: ['system'],
      summary: 'Read-only Database Vault restore supervisor status',
      description:
        'Returns current restore lock/run phase, circuit breaker state, and recovery key file readiness (boolean only). Never exposes secrets or presigned URLs.',
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              additionalProperties: true,
            },
          },
        },
      },
    },
    handler: async (_req, reply) => {
      const status = await opts.getStatus();
      return reply.send({ success: true, data: status });
    },
  });
};

export default backupRestoreRoutes;
