import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import loadWithStubs from '../../testing/loadWithStubs';
import type * as Subject from './coreHubAnswer';

const here = (p: string): string => path.resolve(__dirname, p);

const NAMES = [
  'CORE_HUB_NAME',
  'GS_DR_CONTROL_PORT',
  'UPDATE_VERIFY_CORE_HUB_ANSWER',
] as const;
const HUB = 'gluesync-core-hub';
const LOCAL = '127.0.0.1';

type Reply = Readonly<{
  status: number;
  body?: unknown;
  headers?: http.OutgoingHttpHeaders;
}>;

describe('coreHubAnswer', () => {
  const saved = new Map(NAMES.map(name => [name, process.env[name]]));
  const servers: http.Server[] = [];

  beforeEach(() => {
    NAMES.forEach(name => {
      delete process.env[name];
    });
  });

  afterEach(async () => {
    saved.forEach((value, name) => {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    });
    await Promise.all(
      servers.splice(0).map(
        server =>
          new Promise<void>(resolve => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
    );
  });

  // Resolves to the port. Without a reply it accepts and never answers.
  const serve = async (reply?: Reply): Promise<number> => {
    const server = http.createServer((_req, res) => {
      if (reply) {
        res.writeHead(reply.status, {
          'content-type': 'application/json',
          ...reply.headers,
        });
        res.end(JSON.stringify(reply.body ?? {}));
      }
    });
    servers.push(server);
    await new Promise<void>(resolve => {
      server.listen(0, LOCAL, () => resolve());
    });
    return (server.address() as AddressInfo).port;
  };

  // A port nothing listens on
  const closedPort = async (): Promise<number> => {
    const port = await serve();
    const server = servers.pop();
    await new Promise<void>(resolve => {
      server?.close(() => resolve());
    });
    return port;
  };

  const load = (
    settings: Readonly<{
      port?: number;
      pair?: boolean;
      unreadable?: boolean;
      url?: string;
    }> = {},
  ) => {
    const warnings: unknown[][] = [];
    const subject = loadWithStubs<typeof Subject>(here('./coreHubAnswer'), {
      [here('../composeFile/readComposeFile/readComposeFile')]: {
        readComposeFile: async () => {
          if (settings.unreadable) {
            throw new Error('half written');
          }
          return {
            services: {
              [HUB]: { environment: { GLUESYNC_PORT: `${settings.port}` } },
            },
          };
        },
      },
      [here('../disasterRecovery/disasterRecovery')]: {
        coreHubName: () => process.env.CORE_HUB_NAME ?? HUB,
        declaredValue: async (service: {
          environment: Record<string, string>;
        }) => service.environment.GLUESYNC_PORT,
        isDisasterRecoveryEnabled: async () => settings.pair ?? false,
      },
      [here('../../security/corehubIntrospect')]: {
        resolveCoreHubUrl: () => settings.url,
      },
      [here('../../utils/logger')]: {
        getLogger: () => ({
          warn: (...args: unknown[]) => warnings.push(args),
        }),
      },
    });
    return { ...subject, warnings };
  };

  const ask = async (
    settings: Parameters<typeof load>[0],
    addresses: ReadonlyArray<string> = [LOCAL],
  ) => (await load(settings).createCoreHubProbe(HUB))?.(addresses);

  describe('createCoreHubProbe', () => {
    it('is for Core Hub only, and can be turned off', async () => {
      const { createCoreHubProbe } = load();
      assert.equal(await createCoreHubProbe('grafana'), undefined);
      assert.equal(typeof (await createCoreHubProbe(HUB)), 'function');
      process.env.UPDATE_VERIFY_CORE_HUB_ANSWER = 'False';
      assert.equal(await createCoreHubProbe(HUB), undefined);
    });

    // An older Core Hub redirects what it does not know to its UI, or wants a
    // token: it is up all the same
    [200, 302, 401, 404].forEach(status => {
      it(`takes a ${status} for an answer`, async () => {
        const port = await serve({
          status,
          headers: { location: 'http://127.0.0.1:1/ui' },
        });
        assert.equal(await ask({ port }), 'serving');
      });
    });

    it('does not take a 503 for an answer', async () => {
      assert.equal(await ask({ port: await serve({ status: 503 }) }), 'silent');
    });

    it('is silent when nothing listens, and without an address', async () => {
      const port = await closedPort();
      assert.equal(await ask({ port }), 'silent');
      assert.equal(await ask({ port }, []), 'silent');
    });

    it('knows the standby of a disaster-recovery pair by its control port', async () => {
      const port = await closedPort();
      process.env.GS_DR_CONTROL_PORT = String(
        await serve({ status: 200, body: { role: 'STANDBY' } }),
      );
      assert.equal(await ask({ port, pair: true }), 'standby');
      assert.equal(await ask({ port, pair: false }), 'silent');
    });

    it('waits for the main port of the active site of a pair', async () => {
      const port = await closedPort();
      process.env.GS_DR_CONTROL_PORT = String(
        await serve({ status: 200, body: { role: 'ACTIVE' } }),
      );
      assert.equal(await ask({ port, pair: true }), 'silent');
    });

    it('goes on with the defaults when the compose file cannot be read', async () => {
      const { createCoreHubProbe, warnings } = load({ unreadable: true });
      assert.equal(typeof (await createCoreHubProbe(HUB)), 'function');
      assert.equal(warnings.length, 1);
    });
  });

  describe('containerAddresses', () => {
    it('are those of its networks', () => {
      assert.deepEqual(
        load().containerAddresses({
          HostConfig: { NetworkMode: 'gluesync-net' },
          NetworkSettings: {
            Networks: {
              a: { IPAddress: '172.18.0.5' },
              b: { IPAddress: '' },
              c: { IPAddress: '172.19.0.5' },
            },
          },
        }),
        ['172.18.0.5', '172.19.0.5'],
      );
      assert.deepEqual(load().containerAddresses({}), []);
    });

    it("are where Core Hub is configured on the host's network", () => {
      const host = {
        HostConfig: { NetworkMode: 'host' },
        NetworkSettings: { Networks: { host: { IPAddress: '' } } },
      };
      assert.deepEqual(
        load({ url: 'https://host.docker.internal:1717' }).containerAddresses(
          host,
        ),
        ['host.docker.internal'],
      );
      assert.deepEqual(load().containerAddresses(host), []);
    });
  });

  describe('hadOpenedDatabase', () => {
    it('knows a Core Hub that could not open its port by its log', async () => {
      const { hadOpenedDatabase } = load();
      const asked: unknown[] = [];
      assert.equal(
        await hadOpenedDatabase({
          logs: async options => {
            asked.push(options);
            return Buffer.from(
              'ERROR The Gluesync web server could not start on port 1717: CoreHub is exiting\njava.io.IOException',
            );
          },
        }),
        true,
      );
      assert.deepEqual(asked, [{ stdout: true, stderr: true, tail: 1000 }]);
      assert.equal(
        await hadOpenedDatabase({ logs: async () => 'migration failed' }),
        false,
      );
    });

    it('says no when the log cannot be read', async () => {
      const { hadOpenedDatabase, warnings } = load();
      assert.equal(
        await hadOpenedDatabase({
          logs: async () => {
            throw new Error('logging driver does not support reading');
          },
        }),
        false,
      );
      assert.equal(warnings.length, 1);
    });

    it('says no when the log does not come', async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const { hadOpenedDatabase, warnings } = load();
      const answer = hadOpenedDatabase({ logs: () => new Promise(() => {}) });
      t.mock.timers.tick(5000);

      assert.equal(await answer, false);
      assert.equal(warnings.length, 1);
    });
  });

  describe('createAnswerMemory', () => {
    it('keeps serving for good, and a standby over a later silence', async () => {
      const memory = load().createAnswerMemory();
      assert.equal(memory.answer(), undefined);
      await memory.ask(async () => 'silent');
      assert.equal(memory.answer(), 'silent');
      await memory.ask(async () => 'standby');
      await memory.ask(async () => 'silent');
      assert.equal(memory.answer(), 'standby');
      await memory.ask(async () => 'serving');
      await memory.ask(() => assert.fail('it already answered'));
      assert.equal(memory.answer(), 'serving');
    });
  });
});
