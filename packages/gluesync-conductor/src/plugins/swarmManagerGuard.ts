import type Docker from 'dockerode';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import {
  ORCHESTRATOR_WAIT_MS,
  detectedOrchestrator,
  isSwarmRefusedOnPodman,
} from '../helpers/orchestrator/getOrchestrator/getOrchestrator';
import waitAtMost from '../helpers/waitAtMost/waitAtMost';
import buildModeUnknownReply from '../helpers/orchestrator/buildModeUnknownReply/buildModeUnknownReply';
import buildDiagnosis from '../diagnosis/buildDiagnosis';
import { BASE_PATH_RETRY_AFTER_SECONDS } from './basePathGuard';
import READ_ONLY_METHODS from './readOnlyMethods';

// Answered without the Swarm API, so they work on a worker too
const ALWAYS_ALLOWED: ReadonlyArray<string> = [
  '/health',
  '/docs',
  '/openapi.json',
  '/documentation',
];

const isAlwaysAllowed = (url: string): boolean => {
  const path = url.split('?')[0];

  return ALWAYS_ALLOWED.some(
    allowed => path === allowed || path.startsWith(`${allowed}/`),
  );
};

// Changes nothing in the installation, and is what support needs when Docker
// does not work
const COLLECT_LOGS = '/collect-logs';

const changesServices = (method: string, url: string): boolean =>
  !READ_ONLY_METHODS.has(method) && url.split('?')[0] !== COLLECT_LOGS;

const verdictOf = async (
  docker: Readonly<Docker>,
): Promise<'unsupported' | 'worker' | 'pass'> => {
  if (await isSwarmRefusedOnPodman(docker)) {
    return 'unsupported';
  }

  const orchestrator = await detectedOrchestrator(docker);

  return orchestrator?.mode === 'swarm' && !orchestrator.isManager
    ? 'worker'
    : 'pass';
};

/**
 * Services, tasks and service logs only answer on a swarm manager. A Conductor
 * that landed on a worker says so instead of failing in every route. Swarm
 * asked for on Podman, which has none, is refused the same way. A Docker that
 * does not answer holds a request here for one wait only. A read then goes on:
 * what needs Docker refuses it, what does not still works. A request that
 * changes something is refused, since this may still turn out to be a worker
 * and nothing after this guard asks.
 */
const swarmManagerGuardPlugin = (
  fastify: Readonly<FastifyInstance>,
  _opts: unknown,
  done: (err?: Readonly<Error>) => void,
): void => {
  fastify.addHook('onRequest', async (req, reply) => {
    if (isAlwaysAllowed(req.url)) {
      return;
    }

    const verdict = await waitAtMost(
      verdictOf(fastify.docker),
      ORCHESTRATOR_WAIT_MS,
    );

    if (!verdict && changesServices(req.method, req.url)) {
      await reply
        .code(503)
        .header('Retry-After', BASE_PATH_RETRY_AFTER_SECONDS)
        .send(buildModeUnknownReply());
      return;
    }

    if (verdict === 'unsupported') {
      await reply.code(501).send({
        success: false,
        error: 'Docker Swarm is not available on Podman',
        message:
          'CONDUCTOR_ORCHESTRATOR=swarm was asked for, but this engine is Podman, which has no Swarm mode. Run Gluesync with Compose.',
        diagnosis: buildDiagnosis({ code: 'SWARM_UNSUPPORTED_ON_PODMAN' }),
      });
      return;
    }

    if (verdict === 'worker') {
      await reply.code(503).send({
        success: false,
        error: 'Conductor is not running on a swarm manager',
        message:
          'Docker Swarm services can only be managed from a manager node. Run Conductor on a manager.',
        diagnosis: buildDiagnosis({ code: 'SWARM_NOT_MANAGER' }),
      });
    }
  });

  done();
};

// Wrap with fastify-plugin to disable encapsulation
export default fp(swarmManagerGuardPlugin, {
  name: 'swarm-manager-guard',
  encapsulate: false,
});
