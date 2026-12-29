import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import Docker from 'dockerode';

import loadWithStubs from '../../testing/loadWithStubs';

type Subject = typeof import('./npipeAgent');
type BuildRequest = Parameters<Subject['retryBusyPipeRequests']>[0];

// Calls `onDebug` for each debug line the subject logs
const load = (onDebug: () => void = () => undefined): Subject =>
  loadWithStubs<Subject>(path.resolve(__dirname, 'npipeAgent'), {
    [path.resolve(__dirname, '../logger')]: {
      getLogger: () => ({ debug: onDebug }),
    },
  });

const subject = load();

// docker-modem lets DOCKER_HOST win over the socketPath a test gives it, and
// CI runners set it
const savedDockerHost = process.env.DOCKER_HOST;

beforeEach(() => {
  delete process.env.DOCKER_HOST;
});

afterEach(() => {
  if (savedDockerHost !== undefined) {
    process.env.DOCKER_HOST = savedDockerHost;
  }
});

const POLICY = { maxAttempts: 4, firstDelayMs: 1, maxDelayMs: 2 };

const connectError = (code: string): Error =>
  Object.assign(new Error(`connect ${code} //./pipe/docker_engine`), {
    code,
    syscall: 'connect',
  });

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'npipe-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

// A unix socket path in the scratch directory, standing in for the pipe
const socketPathFor = (name: string): string => path.join(scratch, name);

// An engine that answers /_ping, counting the requests it receives
const fakeEngine = () => {
  const requests: string[] = [];
  const server = http.createServer((request, response) => {
    // eslint-disable-next-line functional/immutable-data -- spy
    requests.push(`${request.method} ${request.url}`);
    response.end('OK');
  });
  return { requests, server };
};

const listen = (server: http.Server, socketPath: string): Promise<void> =>
  new Promise(resolve => {
    server.listen(socketPath, resolve);
  });

const close = (server: http.Server): Promise<void> =>
  new Promise(resolve => {
    server.close(() => resolve());
  });

describe('createNpipeAgent', () => {
  // Node 24.24.0 probes a socket handed over already connected for unread
  // data; on a Windows named pipe the probe fails and every request ended
  // with "socket hang up". A socket still connecting is not probed.
  it('hands the request its socket while the connect is still pending', async () => {
    const socketPath = socketPathFor('pending.sock');
    const { server } = fakeEngine();
    await listen(server, socketPath);

    const agent = subject.createNpipeAgent();
    const seen = await new Promise<{ connecting: boolean; status?: number }>(
      (resolve, reject) => {
        // eslint-disable-next-line functional/no-let -- set on 'socket'
        let connecting = false;
        http
          .request({ socketPath, path: '/_ping', agent }, response => {
            response.resume();
            response.on('end', () =>
              resolve({ connecting, status: response.statusCode }),
            );
          })
          .on('socket', socket => {
            connecting = socket.connecting;
          })
          .on('error', reject)
          .end();
      },
    );

    await close(server);
    assert.deepEqual(seen, { connecting: true, status: 200 });
  });

  it('does not keep connections alive', () => {
    const agent = subject.createNpipeAgent() as http.Agent & {
      keepAlive: boolean;
    };
    assert.equal(agent.keepAlive, false);
  });
});

// buildRequest that plays `outcomes` in order, recording each call
const scripted = (outcomes: ReadonlyArray<Error | 'ok'>) => {
  const calls: Array<ReadonlyArray<unknown>> = [];
  const buildRequest: BuildRequest = (options, context, data, callback) => {
    // eslint-disable-next-line functional/immutable-data -- spy
    calls.push([options, context, data]);
    const outcome = outcomes[Math.min(calls.length, outcomes.length) - 1];
    setImmediate(() =>
      outcome === 'ok' ? callback(null, 'result') : callback(outcome, null),
    );
  };
  return { calls, buildRequest };
};

const send = (
  buildRequest: BuildRequest,
  context: Readonly<{ openStdin?: boolean }> = {},
  data: unknown = undefined,
): Promise<{ error: Error | null; result: unknown; callbacks: number }> =>
  new Promise(resolve => {
    const results: Array<[Error | null, unknown]> = [];
    subject.retryBusyPipeRequests(buildRequest, POLICY)(
      { path: '/_ping' },
      context,
      data,
      (error, result) => {
        // eslint-disable-next-line functional/immutable-data -- spy
        results.push([error, result]);
        // Any second callback would land before this one resolves
        setImmediate(() =>
          resolve({
            error: results[0][0],
            result: results[0][1],
            callbacks: results.length,
          }),
        );
      },
    );
  });

describe('retryBusyPipeRequests', () => {
  it('sends once when the pipe is free', async () => {
    const { calls, buildRequest } = scripted(['ok']);
    const { error, result, callbacks } = await send(buildRequest);

    assert.equal(error, null);
    assert.equal(result, 'result');
    assert.equal(callbacks, 1);
    assert.equal(calls.length, 1);
  });

  it('sends again after a busy connect, with the same request', async () => {
    const { calls, buildRequest } = scripted([
      connectError('ENOENT'),
      connectError('EBUSY'),
      'ok',
    ]);
    const { error, result, callbacks } = await send(buildRequest, {}, '{}');

    assert.equal(error, null);
    assert.equal(result, 'result');
    assert.equal(callbacks, 1);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2], calls[0]);
  });

  it('gives up after the last attempt with the last error', async () => {
    const { calls, buildRequest } = scripted([
      connectError('ENOENT'),
      connectError('ENOENT'),
      connectError('ENOENT'),
      connectError('EBUSY'),
      'ok',
    ]);
    const { error, callbacks } = await send(buildRequest);

    assert.equal((error as NodeJS.ErrnoException).code, 'EBUSY');
    assert.equal(callbacks, 1);
    assert.equal(calls.length, POLICY.maxAttempts);
  });

  it('answers at once an error that is not a busy pipe', async () => {
    const notBusy = [
      connectError('ECONNREFUSED'),
      connectError('EACCES'),
      Object.assign(new Error('read ECONNRESET'), {
        code: 'ECONNRESET',
        syscall: 'read',
      }),
      // An ENOENT that is not the connect's: the request may have been sent
      Object.assign(new Error('ENOENT'), { code: 'ENOENT', syscall: 'open' }),
      Object.assign(new Error('(HTTP code 404) no such container'), {
        statusCode: 404,
      }),
    ];

    await Promise.all(
      notBusy.map(async failure => {
        const { calls, buildRequest } = scripted([failure, 'ok']);
        const { error, callbacks } = await send(buildRequest);

        assert.equal(error, failure);
        assert.equal(callbacks, 1);
        assert.equal(calls.length, 1);
      }),
    );
  });

  it('does not send a streamed body again', async () => {
    const { calls, buildRequest } = scripted([connectError('ENOENT'), 'ok']);
    const { error } = await send(buildRequest, {}, Readable.from(['tar']));

    assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT');
    assert.equal(calls.length, 1);
  });

  it('does not open stdin again', async () => {
    const { calls, buildRequest } = scripted([connectError('ENOENT'), 'ok']);
    const { error } = await send(buildRequest, { openStdin: true }, '{}');

    assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT');
    assert.equal(calls.length, 1);
  });
});

describe('withBusyPipeRetry', () => {
  // The real dockerode, docker-modem and agent, on an engine whose socket
  // only appears once a connect has failed: the ping goes through, once
  it('pings an engine whose socket was busy at first', async () => {
    const socketPath = socketPathFor('busy.sock');
    const { requests, server } = fakeEngine();
    const listening: Array<Promise<void>> = [];
    const withRetry = load(() => {
      if (listening.length === 0) {
        // eslint-disable-next-line functional/immutable-data -- once
        listening.push(listen(server, socketPath));
      }
    });

    const docker = withRetry.withBusyPipeRetry(
      new Docker({
        socketPath,
        agent: withRetry.createNpipeAgent(),
      } as Docker.DockerOptions),
      { maxAttempts: 200, firstDelayMs: 1, maxDelayMs: 5 },
    );

    const answer: unknown = await docker.ping();
    await Promise.all(listening);
    await close(server);

    assert.equal(String(answer), 'OK');
    assert.equal(listening.length, 1);
    assert.deepEqual(requests, ['GET /_ping']);
  });
});
