import type Docker from 'dockerode';

import { getDecidedOrchestrator } from '../orchestrator/getOrchestrator/getOrchestrator';
import type { Orchestrator } from '../orchestrator/getOrchestrator/getOrchestrator.model';
import { ContainerEngine, getContainerEngine } from './containerEngine';
import { resolveRunningConductorVersion } from '../../functions/utility/collectLogs/supportPortalUpload';

/**
 * Which environment manages this Gluesync installation, as CoreHub receives
 * it in the `Module-Environment` header of the `/ext-module` handshake. The
 * Gluesync Kubernetes Operator sends `gko` the same way.
 */
export type ManagedEnvironment =
  | 'conductor-docker'
  | 'conductor-podman'
  | 'conductor-swarm';

export const MANAGED_ENVIRONMENT_HEADER = 'Module-Environment';

/**
 * The version of this Conductor, and of the engine it manages (Docker or
 * Podman), as CoreHub reports them in GET /system/environment
 * (managerVersion, runtimeVersion). The Kubernetes Operator sends the same
 * headers with its own build and the Kubernetes server version.
 */
export const MODULE_VERSION_HEADER = 'Module-Version';
export const MODULE_RUNTIME_VERSION_HEADER = 'Module-Runtime-Version';

// CoreHub ignores a longer value, so it is not sent
const MAX_VERSION_HEADER = 64;

export type ModuleVersions = Readonly<{
  version?: string;
  runtimeVersion?: string;
}>;

const usableVersion = (value: string | undefined): string | undefined => {
  const text = value?.trim() ?? '';
  return text !== '' && text !== 'unknown' && text.length <= MAX_VERSION_HEADER
    ? text
    : undefined;
};

/**
 * Module-Version and Module-Runtime-Version, each only when known: an empty,
 * unknown or over-long value is left out rather than reported wrong.
 */
export const moduleVersionHeaders = (
  versions: ModuleVersions,
): Readonly<Record<string, string>> => {
  const version = usableVersion(versions.version);
  const runtimeVersion = usableVersion(versions.runtimeVersion);
  return {
    ...(version && { [MODULE_VERSION_HEADER]: version }),
    ...(runtimeVersion && { [MODULE_RUNTIME_VERSION_HEADER]: runtimeVersion }),
  };
};

/**
 * Podman has no Swarm, so it is told by the engine alone; on Docker the
 * orchestrator the Conductor actually runs (a stack service or Compose)
 * decides. `undefined` when what is needed is unknown: never a guess.
 */
export const toManagedEnvironment = (
  engine: ContainerEngine | undefined,
  orchestrator: Orchestrator | undefined,
): ManagedEnvironment | undefined => {
  if (engine?.engine === 'podman') {
    return 'conductor-podman';
  }

  if (!engine || !orchestrator) {
    return undefined;
  }

  return orchestrator.mode === 'swarm' ? 'conductor-swarm' : 'conductor-docker';
};

/**
 * The environment, asked of the engine (`/version`, `/info`) and of the
 * Conductor's own container labels; both answers are cached once known.
 */
export const getManagedEnvironment = async (
  docker: Readonly<Docker>,
): Promise<ManagedEnvironment | undefined> => {
  const engine = await getContainerEngine(docker);

  if (engine?.engine === 'podman') {
    return 'conductor-podman';
  }

  return toManagedEnvironment(engine, await getDecidedOrchestrator(docker));
};

/**
 * The handshake headers for CoreHub: none until the environment is known.
 */
export const managedEnvironmentHeaders = (
  environment: ManagedEnvironment | undefined,
): Readonly<Record<string, string>> =>
  environment ? { [MANAGED_ENVIRONMENT_HEADER]: environment } : {};

// How long the first connection to CoreHub waits for the engine to answer
export const ENVIRONMENT_WAIT_MS = 1500;

type HeaderTarget = Readonly<{
  setExtraHeaders: (provider: () => Readonly<Record<string, string>>) => void;
}>;

/**
 * Has the SDK client send `Module-Environment` on every connection to
 * CoreHub. Returns a promise that settles once the environment is known or
 * after `waitMs`, whichever is first, so the first connection can carry it
 * without ever being held up by an engine that does not answer. Until it is
 * known, every connection asks again in the background, and the next one
 * sends it.
 */
export const reportManagedEnvironment = (
  client: HeaderTarget,
  docker: () => Readonly<Docker>,
  waitMs: number = ENVIRONMENT_WAIT_MS,
  conductorVersion: (
    engine: Readonly<Docker>,
  ) => Promise<string | undefined> = resolveRunningConductorVersion,
): Promise<void> => {
  const known = new Map<'value', ManagedEnvironment>();
  const versions = new Map<'value', ModuleVersions>();
  const inFlight = new Map<'current', Promise<void>>();

  const detect = (): Promise<void> => {
    const running = inFlight.get('current');
    if (running) {
      return running;
    }
    // Versions are a bonus: never a reason to hold back the environment
    const optional = async <T>(
      read: () => Promise<T>,
    ): Promise<T | undefined> => {
      try {
        return await read();
      } catch {
        return undefined;
      }
    };
    const run = async (): Promise<void> => {
      const engine = docker();
      const environment = await getManagedEnvironment(engine);
      if (!environment) {
        return;
      }
      const [runtime, version] = await Promise.all([
        optional(() => getContainerEngine(engine)),
        optional(() => conductorVersion(engine)),
      ]);
      versions.set('value', {
        version,
        runtimeVersion: runtime?.version,
      });
      known.set('value', environment);
    };
    const attempt = Promise.resolve()
      .then(run)
      .catch(() => undefined)
      .finally(() => inFlight.delete('current'));
    inFlight.set('current', attempt);
    return attempt;
  };

  client.setExtraHeaders(() => {
    const environment = known.get('value');
    if (!environment) {
      detect().catch(() => undefined);
    }
    return {
      ...managedEnvironmentHeaders(environment),
      ...(environment && moduleVersionHeaders(versions.get('value') ?? {})),
    };
  });

  return Promise.race([
    detect(),
    new Promise<void>(resolve => {
      setTimeout(resolve, waitMs).unref?.();
    }),
  ]);
};
