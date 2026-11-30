import axios, { type AxiosInstance } from 'axios';
import * as https from 'node:https';

import { getGluesyncSdkClient } from '../../gluesyncSdkClient';
import {
  resolveCoreHubUrl,
  shouldVerifySsl,
} from '../../security/corehubIntrospect';
import { getLogger } from '../../utils/logger';
import stripTrailingSlashes from '../../utils/stripTrailingSlashes';
import {
  CoreHubPipeline,
  CoreHubPipelinesApi,
  CoreHubPipelinesApiOptions,
} from './coreHubPipelinesApi.model';
import {
  CoreHubApiError,
  CoreHubUnreachableError,
} from './pipelineMaintenance.errors';

const READ_TIMEOUT_MS = 15_000;
const COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
const RENEW_TIMEOUT_MS = 30_000;

const sdkToken = (): string | null => {
  try {
    return getGluesyncSdkClient(getLogger()).token;
  } catch {
    return null;
  }
};

const sdkRenewToken = async (): Promise<string | null> => {
  try {
    return await getGluesyncSdkClient(getLogger()).renewToken(RENEW_TIMEOUT_MS);
  } catch {
    return null;
  }
};

const isUnauthorized = (error: unknown): boolean =>
  axios.isAxiosError(error) && error.response?.status === 401;

// A Core Hub before 2.3.2 has no /system/conditions and answers it with a
// redirect to its web UI (the 404 handler in CoreHub.kt sends every path it
// does not count as API to /ui/v2). Followed, the redirect ends on the UI page,
// served without authentication: a 200 that extends no session.
const isMissingRoute = (error: unknown): boolean => {
  const status = axios.isAxiosError(error) ? error.response?.status : undefined;
  return (
    status === 404 || (status !== undefined && status >= 300 && status < 400)
  );
};

// What Core Hub's authentication answers a token it does not accept
// (GluesyncJwtAuthentication.kt). /authentication/me also answers 401 to a
// module whose token passed, because no user has the module's tag as name.
const TOKEN_REFUSED_TEXT = 'Invalid authorization token';

// In-memory, open to every role, no log line (SystemRoutes.kt, Core Hub
// 2.3.2 and later); an older Core Hub answers 404 or a redirect to its UI, and
// /authentication/me is used instead
const SESSION_PATH = '/system/conditions';
const SESSION_FALLBACK_PATH = '/authentication/me';

const upstreamText = (data: unknown): string => {
  if (typeof data === 'string') {
    return data.slice(0, 300);
  }
  const body = data as
    | Readonly<{ message?: unknown; exceptionMessage?: unknown }>
    | undefined;
  return [body?.message, body?.exceptionMessage]
    .filter(part => typeof part === 'string' && part !== '')
    .join(' - ');
};

// Only Core Hub's own authentication refusal means the token is dead: a 401
// from something else (a proxy in front of it) must not start a renewal at
// every keepalive tick
const refusedByCoreHub = (error: unknown): boolean =>
  axios.isAxiosError(error) &&
  upstreamText(error.response?.data).startsWith(TOKEN_REFUSED_TEXT);

const asApiError = (what: string, error: unknown): Error => {
  if (error instanceof CoreHubUnreachableError) {
    return error;
  }
  if (axios.isAxiosError(error) && error.response) {
    const text = upstreamText(error.response.data);
    const said = text ? ` (${text})` : '';
    return new CoreHubApiError(
      `${what}: Core Hub answered ${error.response.status}${said}`,
      error.response.status,
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return new CoreHubUnreachableError(
    `${what}: Core Hub unreachable (${message})`,
  );
};

const asPipeline = (raw: unknown): CoreHubPipeline | null => {
  const p = raw as Readonly<Record<string, unknown>> | null;
  if (!p || typeof p.id !== 'string') {
    return null;
  }
  return {
    id: p.id,
    name: typeof p.name === 'string' ? p.name : undefined,
    // Older Core Hubs may not send it: a pipeline counts as configured then
    configurationCompleted: p.configurationCompleted !== false,
    isInMaintenanceMode: p.isInMaintenanceMode === true,
  };
};

const isActive = (raw: unknown): boolean => {
  const status = raw as Readonly<Record<string, unknown>> | null;
  return status?.isSyncActive === true || status?.isMigrationActive === true;
};

/**
 * The Core Hub REST endpoints the update uses to put pipelines in maintenance
 * mode and back (gluesync-kotlin `corehub/.../server/route/rest/`:
 * `PipelinesRoutes.kt` and `SyncCommandRoutes.kt`, mounted under `/pipelines`).
 * The Conductor authenticates with the token Core Hub gave it in the module
 * handshake (role EXTERNAL_MODULE, which may start and stop replication).
 *
 * Core Hub ends that session once it goes unused for its session duration (72
 * hours by default) while the module WebSocket stays up, so an update days
 * after the last handshake gets 401. On a 401 the Conductor gets a new token
 * with a new handshake and sends the request once more, as Chronos does.
 */
const createCoreHubPipelinesApi = (
  options: CoreHubPipelinesApiOptions = {},
): CoreHubPipelinesApi => {
  const baseUrl = options.baseUrl ?? resolveCoreHubUrl;
  const token = options.token ?? sdkToken;
  const renewToken = options.renewToken ?? sdkRenewToken;
  const verifySsl = options.verifySsl ?? shouldVerifySsl();
  const client: AxiosInstance = axios.create({
    httpsAgent: verifySsl
      ? undefined
      : new https.Agent({ rejectUnauthorized: false }),
  });

  const target = (path: string) => {
    const base = baseUrl();
    if (!base) {
      throw new CoreHubUnreachableError('Core Hub address not known yet');
    }
    const jwt = token();
    if (!jwt) {
      throw new CoreHubUnreachableError(
        'the Conductor is not connected to Core Hub (no module token)',
      );
    }
    return { url: `${stripTrailingSlashes(base)}${path}`, jwt };
  };

  const send = async (
    method: 'get' | 'post',
    url: string,
    jwt: string,
    timeout: number,
    redirects: 'follow' | 'refuse' = 'follow',
  ): Promise<unknown> => {
    const headers = { Authorization: `Bearer ${jwt}` };
    const config =
      redirects === 'refuse'
        ? { headers, timeout, maxRedirects: 0 }
        : { headers, timeout };
    const response =
      method === 'get'
        ? await client.get(url, config)
        : await client.post(url, undefined, config);
    return response.data;
  };

  // A token for the request refused with `rejected`: the current one when
  // another request already renewed it, a new one when `rejected` is still
  // the current one. No token at all means a connection is already under way
  // (a renewal that timed out, the SDK reconnecting): no second one is started.
  const tokenAfter401 = async (rejected: string): Promise<string | null> => {
    const current = token();
    if (current !== rejected) {
      return current;
    }
    return renewToken();
  };

  const call = async <T>(
    what: string,
    method: 'get' | 'post',
    path: string,
    timeout: number,
  ): Promise<T> => {
    try {
      const { url, jwt } = target(path);
      try {
        return (await send(method, url, jwt, timeout)) as T;
      } catch (error) {
        if (!isUnauthorized(error)) {
          throw error;
        }
        getLogger().warn(
          `[pipeline-maintenance] ${what}: Core Hub refused the module token, getting a new one`,
        );
        const fresh = await tokenAfter401(jwt);
        if (!fresh) {
          throw new CoreHubUnreachableError(
            `${what}: Core Hub refused the module token and gave no new one yet`,
          );
        }
        return (await send(method, url, fresh, timeout)) as T;
      }
    } catch (error) {
      throw asApiError(what, error);
    }
  };

  const id = encodeURIComponent;
  const readTimeout = options.timeoutMs ?? READ_TIMEOUT_MS;
  const commandTimeout = options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;

  // Whether Core Hub refused `jwt` itself. Any authenticated call extends the
  // session behind it, whatever the route then answers.
  const tokenRefused = async (base: string, jwt: string): Promise<boolean> => {
    try {
      await send('get', `${base}${SESSION_PATH}`, jwt, readTimeout, 'refuse');
      return false;
    } catch (error) {
      if (isUnauthorized(error)) {
        return refusedByCoreHub(error);
      }
      if (!isMissingRoute(error)) {
        throw error;
      }
    }
    try {
      await send('get', `${base}${SESSION_FALLBACK_PATH}`, jwt, readTimeout);
      return false;
    } catch (error) {
      if (isUnauthorized(error)) {
        return refusedByCoreHub(error);
      }
      throw error;
    }
  };

  return {
    listPipelines: async () => {
      const data = await call<unknown>(
        'listing the pipelines',
        'get',
        '/pipelines',
        readTimeout,
      );
      if (!Array.isArray(data)) {
        throw new CoreHubApiError(
          'listing the pipelines: Core Hub did not answer with a list',
          200,
        );
      }
      return data
        .map(asPipeline)
        .filter((p): p is CoreHubPipeline => p !== null);
    },
    isRunning: async pipelineId => {
      const data = await call<unknown>(
        `reading the status of pipeline ${pipelineId}`,
        'get',
        `/pipelines/${id(pipelineId)}/entities-status`,
        readTimeout,
      );
      return Array.isArray(data) && data.some(isActive);
    },
    enterMaintenance: async pipelineId => {
      await call(
        `putting pipeline ${pipelineId} in maintenance mode`,
        'post',
        `/pipelines/${id(pipelineId)}/commands/maintenance/enter`,
        commandTimeout,
      );
    },
    exitMaintenance: async pipelineId => {
      await call(
        `taking pipeline ${pipelineId} out of maintenance mode`,
        'post',
        `/pipelines/${id(pipelineId)}/commands/maintenance/exit`,
        commandTimeout,
      );
    },
    touchSession: async ({ renew = true } = {}) => {
      const what = 'keeping the Core Hub session alive';
      try {
        const { url: base, jwt } = target('');
        if (!(await tokenRefused(base, jwt))) {
          return 'alive';
        }
        if (!renew) {
          return 'refused';
        }
        return (await tokenAfter401(jwt)) ? 'renewed' : 'not-renewed';
      } catch (error) {
        throw asApiError(what, error);
      }
    },
  };
};

export default createCoreHubPipelinesApi;
