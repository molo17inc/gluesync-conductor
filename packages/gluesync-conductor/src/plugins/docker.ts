import { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { getDocker } from '../utils/docker/getDocker';
import dockerSafeCall from '../utils/docker/dockerSafeCall';
import waitForDockerDaemon from '../helpers/dockerode/waitForDockerDaemon/waitForDockerDaemon';
import { getLogger } from '../utils/logger';

// How long registration waits for the Docker ping. Fastify gives each plugin
// 10 s (AVV_ERR_PLUGIN_EXEC_TIMEOUT), which must stay untouched: a longer wait
// exits the process instead of starting without Docker
export const DOCKER_STARTUP_WAIT_MS = 6000;

const PING_TIMEOUT_MS = 1500;

type DockerPluginOptions = Readonly<{ startupWaitMs?: number }>;

const dockerPlugin = async (
  fastify: Readonly<FastifyInstance>,
  options: DockerPluginOptions,
) => {
  // Always use the unified resilient singleton
  const docker = getDocker();
  const logger = getLogger();

  try {
    // One bounded wait, on the client the server keeps: dockerSafeCall would
    // wait again on a rebuilt client the server never uses
    await waitForDockerDaemon(docker, logger, {
      totalTimeoutMs: options.startupWaitMs ?? DOCKER_STARTUP_WAIT_MS,
      perAttemptTimeoutMs: PING_TIMEOUT_MS,
    });
    fastify.log.info('Docker plugin registered successfully');
  } catch (error) {
    // Start anyway: Docker calls fail per request (and recover with the
    // daemon) instead of the conductor exiting and crash-looping on a slow host.
    // The startup heals wait for Docker on their own (awaitDecidedOrchestrator)
    fastify.log.warn(
      { error },
      'Docker daemon not ready at startup; starting anyway, Docker calls will fail until it answers',
    );
  }

  // Expose Docker + safe wrapper to Fastify
  fastify.decorate('docker', docker);
  fastify.decorate('dockerSafeCall', dockerSafeCall);
};

export default fp(dockerPlugin);
