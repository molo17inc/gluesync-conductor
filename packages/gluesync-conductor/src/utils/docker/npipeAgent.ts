import http from 'node:http';
import type Docker from 'dockerode';
import { getLogger } from '../logger';

export type NpipeRetryPolicy = Readonly<{
  maxAttempts: number;
  firstDelayMs: number;
  maxDelayMs: number;
}>;

// 25, 50, 100, 200, 400, 400, 400 ms: about 1.6 s over 8 attempts
export const DEFAULT_RETRY_POLICY: NpipeRetryPolicy = {
  maxAttempts: 8,
  firstDelayMs: 25,
  maxDelayMs: 400,
};

type RequestCallback = (
  error: Readonly<Error> | null,
  result?: unknown,
) => void;

/** docker-modem's `Modem.buildRequest`: sends one HTTP request */
export type BuildRequest = (
  options: unknown,
  context: Readonly<{ openStdin?: boolean }>,
  data: unknown,
  callback: RequestCallback,
) => void;

// With every instance of the pipe busy, Windows reports the connect as ENOENT
// through node (EBUSY on some builds). A failed connect sent nothing, so only
// then is the request safe to send again
const isBusyPipeConnect = (error: Readonly<Error> | null): boolean => {
  const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException;
  return syscall === 'connect' && (code === 'ENOENT' || code === 'EBUSY');
};

// A body docker-modem streams in (a tar archive, an attached stdin) is
// consumed by the first attempt and cannot be sent again
const isReplayable = (
  context: Readonly<{ openStdin?: boolean }>,
  data: unknown,
): boolean =>
  !context.openStdin &&
  (data === undefined || typeof data === 'string' || Buffer.isBuffer(data));

const retryDelay = (policy: NpipeRetryPolicy, attempt: number): number =>
  Math.min(policy.firstDelayMs * 2 ** (attempt - 1), policy.maxDelayMs);

/**
 * HTTP agent for the Docker Engine's Windows named pipe. Its connect is
 * Node's own, which returns the socket while it is still connecting: Node
 * 24.24.0 probes a socket handed over already connected for unread data, the
 * probe fails on a named pipe, and every request then ends with "socket hang
 * up". Keep-alive stays off, so no pipe connection is reused.
 */
export const createNpipeAgent = (): http.Agent =>
  new http.Agent({ keepAlive: false });

/**
 * Wraps docker-modem's `buildRequest` so that a request whose connect found
 * every instance of the named pipe busy is sent again, with a short backoff.
 * Only a failed connect is retried, and only when the body can be sent again;
 * any other outcome reaches the caller as it came, once.
 */
export const retryBusyPipeRequests =
  (
    buildRequest: BuildRequest,
    policy: NpipeRetryPolicy = DEFAULT_RETRY_POLICY,
  ): BuildRequest =>
  (options, context, data, callback) => {
    const attempt = (count: number): void =>
      buildRequest(options, context, data, (error, result) => {
        if (
          !isBusyPipeConnect(error) ||
          count >= policy.maxAttempts ||
          !isReplayable(context, data)
        ) {
          callback(error, result);
          return;
        }

        const delay = retryDelay(policy, count);
        getLogger().debug(
          {
            attempt: count,
            delay,
            code: (error as NodeJS.ErrnoException).code,
          },
          '[docker] named pipe busy: sending the request again',
        );
        setTimeout(() => attempt(count + 1), delay);
      });

    attempt(1);
  };

/**
 * Makes `docker` send again the requests whose connect found the named pipe
 * busy: many connections opened at once (Restart all inspects every service)
 * find every pipe instance busy and fail with ENOENT.
 */
export const withBusyPipeRetry = (
  // eslint-disable-next-line functional/prefer-immutable-types -- its modem's request step is replaced in place
  docker: Docker,
  policy: NpipeRetryPolicy = DEFAULT_RETRY_POLICY,
): Docker => {
  // buildRequest is private in docker-modem's types
  const modem = docker.modem as unknown as { buildRequest: BuildRequest };
  const buildRequest = modem.buildRequest.bind(modem);

  // eslint-disable-next-line functional/immutable-data -- dockerode builds its own modem: its request step is replaced in place
  modem.buildRequest = retryBusyPipeRequests(buildRequest, policy);

  return docker;
};
