import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';

import buildDiagnosis from '../diagnosis/buildDiagnosis';
import { ensureHostBasePath } from '../helpers/resolveHostBasePath/resolveHostBasePath';
import { getLogger } from '../utils/logger';

// The routes whose operations recreate services or bind host paths from
// BASE_PATH. Reads, log collection and the channel setting need neither
const BINDS_HOST_PATHS: ReadonlyArray<string> = [
  '/containers',
  '/services',
  '/migrate-to-two',
  '/disaster-recovery',
  '/env',
];

const READ_ONLY_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
  'OPTIONS',
]);

export const BASE_PATH_RETRY_AFTER_SECONDS = '30';

const bindsHostPaths = (method: string, url: string): boolean => {
  const path = url.split('?')[0];

  return (
    !READ_ONLY_METHODS.has(method) &&
    BINDS_HOST_PATHS.some(
      prefix => path === prefix || path.startsWith(`${prefix}/`),
    )
  );
};

/**
 * An operation that binds host paths resolves BASE_PATH first, once Docker
 * answers (ensureHostBasePath answers from memory after that). While Docker
 * cannot be asked, it is refused with 503 DOCKER_NOT_READY and Retry-After
 * rather than run on a relative BASE_PATH, which the daemon would resolve
 * against this container's own working directory. Runs after authentication.
 */
const basePathGuardPlugin = (
  fastify: Readonly<FastifyInstance>,
  _opts: unknown,
  done: (err?: Readonly<Error>) => void,
): void => {
  fastify.addHook('preHandler', async (req, reply) => {
    if (!bindsHostPaths(req.method, req.url)) {
      return;
    }

    if ((await ensureHostBasePath(fastify.docker)) === 'settled') {
      return;
    }

    getLogger().warn(
      `[base-path] ${req.method} ${req.url.split('?')[0]} refused: Docker does not answer, so the host project directory is not known yet`,
    );
    await reply
      .code(503)
      .header('Retry-After', BASE_PATH_RETRY_AFTER_SECONDS)
      .send({
        success: false,
        error: 'Docker is not ready',
        details:
          'Conductor cannot ask the Docker daemon for the host project directory of this installation yet',
        diagnosis: buildDiagnosis({ code: 'DOCKER_NOT_READY' }),
      });
  });

  done();
};

export default fp(basePathGuardPlugin, {
  name: 'base-path-guard',
  encapsulate: false,
});
