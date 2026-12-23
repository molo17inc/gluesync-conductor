import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import Docker from 'dockerode';

// The client fills in what it is not given from DOCKER_HOST, and a host it finds
// there (CI sets tcp://127.0.0.1:2375) wins over the socket path
const NOT_FROM_DOCKER_HOST = { host: undefined, protocol: 'http' } as const;

/**
 * A real Docker client on a socket that accepts every connection and never
 * answers, as an engine that hangs does.
 */
export const startHangingDocker = async (): Promise<
  Readonly<{
    docker: Docker;
    // Connections taken so far, and those still open
    seen: () => number;
    open: () => number;
    close: () => Promise<void>;
  }>
> => {
  const socketPath =
    process.platform === 'win32'
      ? String.raw`\\.\pipe\hanging-docker-${randomUUID()}`
      : path.join(os.tmpdir(), `hd-${randomUUID().slice(0, 8)}.sock`);
  const held = new Set<net.Socket>();
  const taken: net.Socket[] = [];
  const server = net.createServer(socket => {
    held.add(socket);
    taken.push(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => held.delete(socket));
    socket.resume();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });

  return {
    docker: new Docker({ ...NOT_FROM_DOCKER_HOST, socketPath }),
    seen: () => taken.length,
    open: () => held.size,
    close: async () => {
      held.forEach(socket => socket.destroy());
      await new Promise<void>(resolve => {
        server.close(() => resolve());
      });
      rmSync(socketPath, { force: true });
    },
  };
};

/**
 * A real Docker client whose connections stay pending, as they do on a busy
 * Windows named pipe: its requests never get a socket.
 */
export const pendingDocker = (): Docker =>
  new Docker({
    ...NOT_FROM_DOCKER_HOST,
    socketPath: '/never-connected.sock',
    agent: Object.assign(new http.Agent(), {
      createConnection: () => undefined,
    }),
  } as Docker.DockerOptions);

/**
 * Makes every `AbortSignal.timeout` of the test end after a few milliseconds,
 * and records the limits that were asked for. Its timer keeps the process
 * alive, as the listening server does in production: Node's own does not.
 * With `until` they end once it resolves instead: for a test that needs the
 * requests to have reached Docker first, however slow the machine is.
 */
export const shortenAbortTimeouts = (
  t: TestContext,
  until?: () => Promise<void>,
): readonly number[] => {
  const asked: number[] = [];

  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const controller = new AbortController();
    const abort = (): void =>
      controller.abort(new DOMException('timed out', 'TimeoutError'));

    asked.push(ms);

    if (until) {
      until().then(abort, abort);
    } else {
      setTimeout(abort, 20);
    }

    return controller.signal;
  });

  return asked;
};
