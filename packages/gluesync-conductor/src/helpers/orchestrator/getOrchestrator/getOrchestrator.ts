import os from 'node:os';
import type Docker from 'dockerode';

import { getLogger } from '../../../utils/logger';
import { getContainerEngine } from '../../containerRuntime/containerEngine';
import answerWithin, {
  DOCKER_ANSWER_TIMEOUT_MS,
  dockerAnswerLimit,
  dockerInfo,
} from '../../dockerode/dockerAnswer/dockerAnswer';
import waitAtMost from '../../waitAtMost/waitAtMost';
import {
  GetDecidedOrchestrator,
  GetOrchestrator,
  Orchestrator,
  SwarmOrchestrator,
} from './getOrchestrator.model';

const SERVICE_LABEL = 'com.docker.swarm.service.name';
const NAMESPACE_LABEL = 'com.docker.stack.namespace';

const COMPOSE: Orchestrator = { mode: 'compose' };

/**
 * How long a caller waits for the mode. The detection itself has more time
 * (DOCKER_ANSWER_TIMEOUT_MS) and goes on: on a host that is only slow the next
 * question, often of the same request, finds the answer, while on an engine
 * that hangs a request that asks twice still ends within one detection.
 */
export const ORCHESTRATOR_WAIT_MS = 5000;

// The mode cannot change while the process runs, so it is decided once
const cache = new Map<string, Orchestrator>();
// The detection in flight, shared by everybody who asks meanwhile
const inFlight = new Map<'detection', Promise<Orchestrator | undefined>>();

export const resetOrchestratorCache = (): void => {
  cache.clear();
  inFlight.clear();
};

type SelfLabels = Readonly<Record<string, string>>;

export const SWARM_UNSUPPORTED_ON_PODMAN = 'SWARM_UNSUPPORTED_ON_PODMAN';

export const swarmUnsupportedOnPodmanError = (): Error =>
  Object.assign(
    new Error(
      'CONDUCTOR_ORCHESTRATOR=swarm is not supported on Podman: Podman has no Swarm mode. Run the kit with Compose (CONDUCTOR_ORCHESTRATOR=compose or unset)',
    ),
    { code: SWARM_UNSUPPORTED_ON_PODMAN },
  );

const isSwarmForced = (): boolean =>
  process.env.CONDUCTOR_ORCHESTRATOR?.trim().toLowerCase() === 'swarm';

/**
 * Swarm was asked for (CONDUCTOR_ORCHESTRATOR=swarm) on an engine that has no
 * Swarm: Podman. Answers false when the engine cannot be asked.
 */
export const isSwarmRefusedOnPodman = async (
  docker: Readonly<Docker>,
  abortSignal?: Readonly<AbortSignal>,
): Promise<boolean> =>
  isSwarmForced() &&
  (await getContainerEngine(docker, abortSignal))?.engine === 'podman';

const isNotFound = (error: unknown): boolean =>
  (error as { statusCode?: number })?.statusCode === 404;

// `undefined` when this process is not a container Docker knows (dev run on a
// host): that is an answer, not a failure. Rejects when Docker does not answer
// within the limit: `abortSignal` when given, else `timeoutMs`.
export const inspectSelf = async (
  docker: Readonly<Docker>,
  {
    timeoutMs = DOCKER_ANSWER_TIMEOUT_MS,
    abortSignal = AbortSignal.timeout(timeoutMs),
  }: Readonly<{ timeoutMs?: number; abortSignal?: AbortSignal }> = {},
): Promise<Docker.ContainerInspectInfo | undefined> => {
  const container = docker.getContainer(os.hostname());

  try {
    return await answerWithin(
      () => container.inspect({ abortSignal }),
      abortSignal,
    );
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }

    throw error;
  }
};

const inspectSelfLabels = async (
  docker: Readonly<Docker>,
  abortSignal: Readonly<AbortSignal>,
): Promise<SelfLabels | undefined> => {
  const inspect = await inspectSelf(docker, { abortSignal });

  return inspect && (inspect.Config?.Labels ?? {});
};

const withoutNamespace = (serviceName: string, namespace: string): string =>
  serviceName.startsWith(`${namespace}_`)
    ? serviceName.slice(namespace.length + 1)
    : serviceName;

const toSwarm = async (
  docker: Readonly<Docker>,
  namespace: string,
  selfService: string,
  abortSignal: Readonly<AbortSignal>,
): Promise<SwarmOrchestrator> => {
  const info = await dockerInfo(docker, abortSignal);

  return {
    mode: 'swarm',
    namespace,
    selfService,
    isManager: info?.Swarm?.ControlAvailable === true,
  };
};

const detect = async (docker: Readonly<Docker>): Promise<Orchestrator> => {
  // One limit for all it asks, however many questions that takes
  const abortSignal = dockerAnswerLimit();
  const forced = process.env.CONDUCTOR_ORCHESTRATOR?.trim().toLowerCase();

  if (forced === 'compose') {
    return COMPOSE;
  }

  if (
    forced === 'swarm' &&
    (await isSwarmRefusedOnPodman(docker, abortSignal))
  ) {
    throw swarmUnsupportedOnPodmanError();
  }

  const labels = await inspectSelfLabels(docker, abortSignal);

  if (forced === 'swarm') {
    const namespace =
      process.env.SWARM_STACK_NAMESPACE?.trim() || labels?.[NAMESPACE_LABEL];

    if (!namespace) {
      throw new Error(
        'CONDUCTOR_ORCHESTRATOR=swarm needs SWARM_STACK_NAMESPACE or a stack label on the Conductor container',
      );
    }

    return toSwarm(
      docker,
      namespace,
      process.env.CONDUCTOR_NAME || 'gluesync-conductor',
      abortSignal,
    );
  }

  const serviceName = labels?.[SERVICE_LABEL];
  const namespace = labels?.[NAMESPACE_LABEL];

  // Started with `docker stack deploy` or a plain `docker service create`: only
  // the first has a stack, and only a stack's services are managed here
  return serviceName && namespace
    ? toSwarm(
        docker,
        namespace,
        withoutNamespace(serviceName, namespace),
        abortSignal,
      )
    : COMPOSE;
};

const startDetection = (
  docker: Readonly<Docker>,
): Promise<Orchestrator | undefined> => {
  const run = async (): Promise<Orchestrator | undefined> => {
    try {
      const orchestrator = await detect(docker);

      cache.set('value', orchestrator);

      return orchestrator;
    } catch (error) {
      getLogger().warn(
        { error },
        '[orchestrator] could not detect the orchestrator',
      );

      return undefined;
    } finally {
      inFlight.delete('detection');
    }
  };
  const detection = run();

  inFlight.set('detection', detection);

  return detection;
};

/**
 * The outcome of the detection, however long it takes (its own limit is
 * DOCKER_ANSWER_TIMEOUT_MS): `undefined` when it failed. For a caller with a
 * wait of its own that has to tell a failure from no outcome yet.
 */
export const detectedOrchestrator: GetDecidedOrchestrator = async docker =>
  cache.get('value') ?? inFlight.get('detection') ?? startDetection(docker);

/**
 * The mode when it could be determined, `undefined` when Docker could not be
 * asked or did not answer within ORCHESTRATOR_WAIT_MS. Unlike
 * `getOrchestrator` it never guesses compose: callers that edit the compose
 * file or recreate containers must not do it inside a swarm just because the
 * daemon was briefly unreachable. Not cached on failure.
 */
export const getDecidedOrchestrator: GetDecidedOrchestrator = async docker =>
  cache.get('value') ??
  waitAtMost(detectedOrchestrator(docker), ORCHESTRATOR_WAIT_MS);

/**
 * Compose or Swarm, decided once per process (see docs/swarm-mode.md).
 * Any failure to find out answers compose, which is the safe default for
 * read-only callers, and is not cached so the next call tries again.
 */
const getOrchestrator: GetOrchestrator = async docker =>
  (await getDecidedOrchestrator(docker)) ?? COMPOSE;

export const isSwarm = async (docker: Readonly<Docker>): Promise<boolean> =>
  (await getOrchestrator(docker)).mode === 'swarm';

export default getOrchestrator;
