/* eslint-disable max-classes-per-file -- typed Error subclasses for instanceof checks */
import { chmod, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import axios, { type AxiosInstance, type AxiosResponse } from 'axios';
import type { Logger } from 'pino';

import { getLogger } from '../../utils/logger';
import type {
  AutoRestoreRequest,
  ClaimRestoreResponse,
  CompleteRestorePayload,
  EnrollRequest,
  EnrollResponse,
  HeartbeatPayload,
  RollbackRestoreRequest,
  SupervisorCommand,
} from './backupRestore.model';

/* eslint-disable functional/no-classes -- typed Error subclasses for instanceof checks */
export class SupervisorAuthError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'SupervisorAuthError';
    this.statusCode = statusCode;
  }
}

export class SupervisorRateLimitError extends Error {
  public readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.name = 'SupervisorRateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}
/* eslint-enable functional/no-classes */

/**
 * Computes a uniform jittered polling interval in `[minMs, maxMs]` (default
 * 15–30s) so short polls avoid load-balancer idle timeouts without thundering
 * herds.
 */
export const computeJitteredPollDelayMs = (
  minMs = 15_000,
  maxMs = 30_000,
  randomFn: () => number = Math.random,
): number => {
  const low = Math.max(1_000, Math.floor(minMs));
  const high = Math.max(low, Math.floor(maxMs));
  const r = Math.min(1, Math.max(0, randomFn()));
  return Math.floor(low + r * (high - low));
};

/** Strips URL query strings and recovery key patterns before logging errors. */
export const redactSensitiveText = (text: string): string =>
  text
    .replace(/(https?:\/\/[^\s?]+)\?[^\s"']+/gi, '$1?[REDACTED]')
    .replace(/GSRK1-[A-Za-z0-9_-]+/g, 'GSRK1-[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');

const parseRetryAfterMs = (header: unknown, fallbackMs = 30_000): number => {
  if (typeof header === 'string') {
    const seconds = Number.parseInt(header.trim(), 10);
    if (Number.isFinite(seconds) && seconds > 0) {
      return seconds * 1_000;
    }
  }
  return fallbackMs;
};

// eslint-disable-next-line functional/no-mixed-types -- config and callbacks
export type SupervisorClientOptions = Readonly<{
  baseUrl: string;
  tokenFile: string;
  enrollmentTokenFile?: string;
  isWindows?: boolean;
  timeoutMs?: number;
  httpClient?: Pick<AxiosInstance, 'get' | 'post'>;
  logger?: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
}>;

export type SupervisorClient = Readonly<{
  hasSupervisorToken: () => Promise<boolean>;
  readSupervisorToken: () => Promise<string | null>;
  enrollFromFileIfNeeded: (
    metadata: Omit<EnrollRequest, 'enrollmentToken'>,
  ) => Promise<EnrollResponse | null>;
  enroll: (request: EnrollRequest) => Promise<EnrollResponse>;
  sendHeartbeat: (payload: HeartbeatPayload) => Promise<void>;
  pollNextCommand: () => Promise<SupervisorCommand | null>;
  claimRestoreRun: (runId: string) => Promise<ClaimRestoreResponse>;
  requestAutoRestore: (
    payload: AutoRestoreRequest,
  ) => Promise<ClaimRestoreResponse | null>;
  requestRollbackRestore: (
    payload: RollbackRestoreRequest,
  ) => Promise<ClaimRestoreResponse>;
  completeRestoreRun: (
    runId: string,
    payload: CompleteRestorePayload,
  ) => Promise<void>;
}>;

const readTrimmedTokenFile = async (
  filePath: string,
): Promise<string | null> => {
  try {
    const raw = await readFile(filePath, 'utf8');
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
};

const writeSecretFile = async (
  filePath: string,
  value: string,
  isWindows: boolean,
): Promise<void> => {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${value.trim()}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  if (!isWindows) {
    await chmod(filePath, 0o600).catch(() => undefined);
  }
};

const mapHttpError = (error: unknown, operation: string): Error => {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    if (status === 401 || status === 403) {
      return new SupervisorAuthError(
        `Oneglue supervisor auth rejected on ${operation} (HTTP ${status})`,
        status,
      );
    }
    if (status === 429) {
      const retryAfterMs = parseRetryAfterMs(
        error.response?.headers?.['retry-after'],
      );
      return new SupervisorRateLimitError(
        `Oneglue supervisor rate limited on ${operation} (HTTP 429)`,
        retryAfterMs,
      );
    }
    const detail = redactSensitiveText(
      typeof error.response?.data?.error === 'string'
        ? error.response.data.error
        : error.message,
    );
    return new Error(
      `Oneglue supervisor ${operation} failed${status ? ` (HTTP ${status})` : ''}: ${detail}`,
    );
  }
  const msg = redactSensitiveText(
    error instanceof Error ? error.message : String(error),
  );
  return new Error(`Oneglue supervisor ${operation} failed: ${msg}`);
};

/**
 * Outbound HTTPS client for Oneglue `/supervisor/v1/*`.
 *
 * Uses site-scoped supervisor bearer tokens stored in a host-local secret file
 * (`ONEGLUE_SUPERVISOR_TOKEN_FILE`) and never logs tokens or presigned URLs.
 */
const createSupervisorClient = (
  options: SupervisorClientOptions,
): SupervisorClient => {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const isWindows = options.isWindows ?? false;
  const logger = options.logger ?? getLogger();
  const http: Pick<AxiosInstance, 'get' | 'post'> =
    options.httpClient ??
    axios.create({
      baseURL: baseUrl,
      timeout: options.timeoutMs ?? 15_000,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });

  const readSupervisorToken = async (): Promise<string | null> =>
    readTrimmedTokenFile(options.tokenFile);

  const hasSupervisorToken = async (): Promise<boolean> =>
    (await readSupervisorToken()) !== null;

  const requireAuthHeaders = async (
    operation: string,
  ): Promise<Readonly<Record<string, string>>> => {
    const token = await readSupervisorToken();
    if (!token) {
      throw new SupervisorAuthError(
        `Supervisor token not configured for ${operation}`,
        401,
      );
    }
    return { Authorization: `Bearer ${token}` };
  };

  const enroll: SupervisorClient['enroll'] = async request => {
    try {
      const response: AxiosResponse<EnrollResponse> = await http.post(
        '/supervisor/v1/enroll',
        request,
      );
      const { data } = response;
      if (!data?.supervisorToken) {
        throw new Error('Enrollment response missing supervisorToken');
      }
      await writeSecretFile(options.tokenFile, data.supervisorToken, isWindows);
      logger.info(
        { supervisorId: data.supervisorId, siteId: data.siteId },
        '[backup-restore] enrolled supervisor with Oneglue',
      );
      return data;
    } catch (error) {
      throw mapHttpError(error, 'enroll');
    }
  };

  const enrollFromFileIfNeeded: SupervisorClient['enrollFromFileIfNeeded'] =
    async metadata => {
      if (await hasSupervisorToken()) {
        return null;
      }
      if (!options.enrollmentTokenFile) {
        return null;
      }
      const enrollmentToken = await readTrimmedTokenFile(
        options.enrollmentTokenFile,
      );
      if (!enrollmentToken) {
        return null;
      }
      const result = await enroll({
        ...metadata,
        enrollmentToken,
      });
      await unlink(options.enrollmentTokenFile).catch((error: unknown) => {
        logger.warn(
          { error },
          '[backup-restore] failed to remove consumed one-time enrollment token file',
        );
      });
      return result;
    };

  const sendHeartbeat: SupervisorClient['sendHeartbeat'] = async payload => {
    const headers = await requireAuthHeaders('heartbeat');
    try {
      await http.post('/supervisor/v1/heartbeat', payload, { headers });
    } catch (error) {
      throw mapHttpError(error, 'heartbeat');
    }
  };

  const pollNextCommand: SupervisorClient['pollNextCommand'] = async () => {
    const headers = await requireAuthHeaders('commands/next');
    try {
      const response: AxiosResponse<
        SupervisorCommand | { command?: SupervisorCommand | null } | null
      > = await http.get('/supervisor/v1/commands/next', { headers });
      if (response.status === 204 || !response.data) {
        return null;
      }
      const { data } = response;
      if ('command' in data) {
        return data.command ?? null;
      }
      if ('runId' in data && typeof data.runId === 'string') {
        return data;
      }
      return null;
    } catch (error) {
      throw mapHttpError(error, 'commands/next');
    }
  };

  const claimRestoreRun: SupervisorClient['claimRestoreRun'] = async runId => {
    const headers = await requireAuthHeaders('restore-runs/claim');
    try {
      const response: AxiosResponse<ClaimRestoreResponse> = await http.post(
        `/supervisor/v1/restore-runs/${encodeURIComponent(runId)}/claim`,
        {},
        { headers },
      );
      return response.data;
    } catch (error) {
      throw mapHttpError(error, 'restore-runs/claim');
    }
  };

  const requestAutoRestore: SupervisorClient['requestAutoRestore'] =
    async payload => {
      const headers = await requireAuthHeaders('auto-restore/request');
      try {
        const response: AxiosResponse<ClaimRestoreResponse | null> =
          await http.post('/supervisor/v1/auto-restore/request', payload, {
            headers,
          });
        if (response.status === 204 || !response.data?.runId) {
          return null;
        }
        return response.data;
      } catch (error) {
        throw mapHttpError(error, 'auto-restore/request');
      }
    };

  const requestRollbackRestore: SupervisorClient['requestRollbackRestore'] =
    async payload => {
      const headers = await requireAuthHeaders('restore-runs/rollback');
      try {
        const response: AxiosResponse<ClaimRestoreResponse> = await http.post(
          '/supervisor/v1/restore-runs/rollback',
          payload,
          { headers },
        );
        return response.data;
      } catch (error) {
        throw mapHttpError(error, 'restore-runs/rollback');
      }
    };

  const completeRestoreRun: SupervisorClient['completeRestoreRun'] = async (
    runId,
    payload,
  ) => {
    const headers = await requireAuthHeaders('restore-runs/complete');
    try {
      await http.post(
        `/supervisor/v1/restore-runs/${encodeURIComponent(runId)}/complete`,
        payload,
        { headers },
      );
    } catch (error) {
      throw mapHttpError(error, 'restore-runs/complete');
    }
  };

  return {
    hasSupervisorToken,
    readSupervisorToken,
    enrollFromFileIfNeeded,
    enroll,
    sendHeartbeat,
    pollNextCommand,
    claimRestoreRun,
    requestAutoRestore,
    requestRollbackRestore,
    completeRestoreRun,
  };
};

export default createSupervisorClient;
