import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type Docker from 'dockerode';

import loadWithStubs from '../../testing/loadWithStubs';
import type { CoreHubAnswer } from '../coreHubAnswer/coreHubAnswer.model';
import { CoreHubKeptError } from '../coreHubAnswer/coreHubAnswer.errors';
import verifyServiceStable from './verifyServiceStable';
import type { VerifyServiceStable } from './verifyServiceStable.model';

type State = {
  Status: string;
  Restarting?: boolean;
  ExitCode: number;
  Health?: { Status: string };
};

// Each poll returns the next observation (the last one repeats).
const dockerSeeing = (
  observations: ReadonlyArray<{ state: State; restarts: number }>,
  log = '',
): Docker => {
  const cursor = new Map<string, number>([['i', 0]]);
  return {
    listContainers: async () => [{ Id: 'c1', State: 'running' }],
    getContainer: () => ({
      logs: async () => Buffer.from(log),
      inspect: async () => {
        const i = cursor.get('i') ?? 0;
        const o = observations[Math.min(i, observations.length - 1)];
        cursor.set('i', i + 1);
        return {
          State: o.state,
          RestartCount: o.restarts,
          HostConfig: { NetworkMode: 'gluesync-net' },
          NetworkSettings: {
            Networks: { 'gluesync-net': { IPAddress: '172.18.0.5' } },
          },
        };
      },
    }),
  } as unknown as Docker;
};

const running: State = { Status: 'running', ExitCode: 0 };
const fast = { windowMs: 30, maxWaitMs: 500, pollMs: 5 };

// Docker drops (refuses the listing) for the first `drops` looks, then answers.
const dockerDropping = (drops: number, error: Error): Docker => {
  const looks = new Map<string, number>([['n', 0]]);
  return {
    listContainers: async () => {
      const n = looks.get('n') ?? 0;
      looks.set('n', n + 1);
      if (n < drops) {
        throw error;
      }
      return [{ Id: 'c1', State: 'running' }];
    },
    getContainer: () => ({
      inspect: async () => ({ State: running, RestartCount: 0 }),
    }),
  } as unknown as Docker;
};

const refused = Object.assign(new Error('connect ECONNREFUSED docker.sock'), {
  code: 'ECONNREFUSED',
});

const loadWithDockerWait = (waits: number[]) =>
  loadWithStubs<{ default: VerifyServiceStable }>(
    path.resolve(__dirname, './verifyServiceStable'),
    {
      [path.resolve(
        __dirname,
        '../dockerode/waitForDockerOutage/waitForDockerOutage',
      )]: {
        default: async () => {
          waits.push(waits.length);
        },
      },
    },
  ).default;

describe('verifyServiceStable', () => {
  it('passes once the container stayed up for the window', async () => {
    await assert.doesNotReject(
      verifyServiceStable(
        dockerSeeing([{ state: running, restarts: 0 }]),
        'grafana',
        fast,
      ),
    );
  });

  it('fails when the new container keeps restarting', async () => {
    await assert.rejects(
      verifyServiceStable(
        dockerSeeing([
          { state: running, restarts: 0 },
          {
            state: { Status: 'running', Restarting: true, ExitCode: 3 },
            restarts: 1,
          },
        ]),
        'grafana',
        fast,
      ),
      /grafana is not staying up after the update \(restarting, exit code 3, restarts 1\)/,
    );
  });

  it('fails when the healthcheck reports unhealthy', async () => {
    await assert.rejects(
      verifyServiceStable(
        dockerSeeing([
          {
            state: { ...running, Health: { Status: 'unhealthy' } },
            restarts: 0,
          },
        ]),
        'chronos',
        fast,
      ),
      /chronos is unhealthy/,
    );
  });

  it('waits for "healthy" and fails if it never comes', async () => {
    await assert.rejects(
      verifyServiceStable(
        dockerSeeing([
          {
            state: { ...running, Health: { Status: 'starting' } },
            restarts: 0,
          },
        ]),
        'core-hub',
        { windowMs: 10, maxWaitMs: 60, pollMs: 5 },
      ),
      /did not become ready/,
    );
  });

  it('waits for Docker when it drops and goes on observing the service', async () => {
    const waits: number[] = [];
    const verify = loadWithDockerWait(waits);
    await assert.doesNotReject(
      verify(dockerDropping(2, refused), 'grafana', fast),
    );
    assert.equal(waits.length, 2);
  });

  it('gives up when Docker keeps dropping', async () => {
    const waits: number[] = [];
    const verify = loadWithDockerWait(waits);
    await assert.rejects(
      verify(dockerDropping(10, refused), 'grafana', fast),
      /ECONNREFUSED/,
    );
    assert.equal(waits.length, 2);
  });

  it('does not wait for Docker on an error that is not a connection problem', async () => {
    const waits: number[] = [];
    const verify = loadWithDockerWait(waits);
    await assert.rejects(
      verify(
        dockerDropping(1, new Error('no such container')),
        'grafana',
        fast,
      ),
      /no such container/,
    );
    assert.equal(waits.length, 0);
  });

  it('does nothing when the verify window is 0', async () => {
    const docker = {
      listContainers: async () => {
        throw new Error('must not be called');
      },
    } as unknown as Docker;
    await assert.doesNotReject(
      verifyServiceStable(docker, 'grafana', { windowMs: 0 }),
    );
  });

  it('fails when no container exists for the service', async () => {
    const docker = {
      listContainers: async () => [],
    } as unknown as Docker;
    await assert.rejects(
      verifyServiceStable(docker, 'grafana', fast),
      /no container found for grafana after the update/,
    );
  });

  // Core Hub has no healthcheck: `running` for longer than the window says
  // nothing about a database migration that fails later (Windows, 2026-12-23)
  describe('a Core Hub that is asked for an answer', () => {
    const up = { state: running, restarts: 0 };
    const crashed = {
      state: { Status: 'running', Restarting: true, ExitCode: 1 },
      restarts: 1,
    };
    // More looks than the window needs: the crash comes well after it
    const upFor = (looks: number) => Array.from({ length: looks }, () => up);

    // One answer per look (the last one repeats)
    const answering = (answers: ReadonlyArray<CoreHubAnswer>) => {
      const asked: Array<ReadonlyArray<string>> = [];
      return {
        asked,
        probe: async (addresses: ReadonlyArray<string>) => {
          asked.push(addresses);
          return answers[Math.min(asked.length, answers.length) - 1];
        },
      };
    };

    it('fails when it crashes after the window without ever answering', async () => {
      const { probe } = answering(['silent']);

      await assert.rejects(
        verifyServiceStable(
          dockerSeeing([...upFor(25), crashed]),
          'gluesync-core-hub',
          { windowMs: 20, maxWaitMs: 5000, pollMs: 2, probe },
        ),
        (error: Error) =>
          /not staying up after the update/.test(error.message) &&
          !(error instanceof CoreHubKeptError),
      );
    });

    it('asks to be kept when its log says that only its port could not be opened', async () => {
      const { probe } = answering(['silent']);

      await assert.rejects(
        verifyServiceStable(
          dockerSeeing(
            [up, crashed],
            'The Gluesync web server could not start on port 1717: CoreHub is exiting',
          ),
          'gluesync-core-hub',
          { ...fast, probe },
        ),
        CoreHubKeptError,
      );
    });

    it('stays up for the window after a late answer too', async () => {
      // Silent for longer than the window, then an answer, and the crash at the
      // very next look
      const { probe } = answering([
        ...Array.from({ length: 25 }, () => 'silent' as const),
        'serving',
      ]);

      await assert.rejects(
        verifyServiceStable(
          dockerSeeing([...upFor(26), crashed]),
          'gluesync-core-hub',
          { windowMs: 20, maxWaitMs: 5000, pollMs: 2, probe },
        ),
        CoreHubKeptError,
      );
    });

    it('is good once it answered and the window is over', async () => {
      const { probe, asked } = answering(['silent', 'silent', 'serving']);

      assert.deepEqual(
        await verifyServiceStable(dockerSeeing([up]), 'gluesync-core-hub', {
          ...fast,
          probe,
        }),
        { answer: 'serving' },
      );
      assert.equal(asked.length, 3, 'not asked again once it answered');
      assert.deepEqual(asked[0], ['172.18.0.5']);
    });

    it('is not failed for being slow: running and silent at the limit', async () => {
      const { probe } = answering(['silent']);

      assert.deepEqual(
        await verifyServiceStable(dockerSeeing([up]), 'gluesync-core-hub', {
          windowMs: 10,
          maxWaitMs: 60,
          pollMs: 5,
          probe,
        }),
        { answer: 'silent' },
      );
    });

    it('is not failed for a healthcheck still starting at the limit', async () => {
      const { probe } = answering(['silent']);

      assert.deepEqual(
        await verifyServiceStable(
          dockerSeeing([
            {
              state: { ...running, Health: { Status: 'starting' } },
              restarts: 0,
            },
          ]),
          'gluesync-core-hub',
          { windowMs: 10, maxWaitMs: 60, pollMs: 5, probe },
        ),
        { answer: 'silent' },
      );
    });

    it('asks to be kept when it crashes after it answered: its database is migrated', async () => {
      const { probe } = answering(['serving']);

      await assert.rejects(
        verifyServiceStable(dockerSeeing([up, crashed]), 'gluesync-core-hub', {
          ...fast,
          probe,
        }),
        (error: Error) =>
          error instanceof CoreHubKeptError &&
          /not staying up after the update.*not rolled back/.test(
            error.message,
          ),
      );
    });

    it('asks to be kept when Docker goes away after it answered', async () => {
      const looks = new Map([['n', 0]]);
      const docker = {
        listContainers: async () => {
          looks.set('n', (looks.get('n') ?? 0) + 1);
          if ((looks.get('n') ?? 0) > 1) {
            throw new Error('docker is gone');
          }
          return [{ Id: 'c1', State: 'running' }];
        },
        getContainer: dockerSeeing([up]).getContainer,
      } as unknown as Docker;
      const { probe } = answering(['serving']);

      await assert.rejects(
        verifyServiceStable(docker, 'gluesync-core-hub', { ...fast, probe }),
        (error: Error) =>
          error instanceof CoreHubKeptError &&
          /docker is gone/.test(error.message),
      );
    });

    // Docker answers the first `looks` looks, then drops for good
    const goneAfter = (looks: number): Docker => {
      const seen = new Map([['n', 0]]);
      return {
        listContainers: async () => {
          seen.set('n', (seen.get('n') ?? 0) + 1);
          if ((seen.get('n') ?? 0) > looks) {
            throw refused;
          }
          return [{ Id: 'c1', State: 'running' }];
        },
        getContainer: dockerSeeing([up]).getContainer,
      } as unknown as Docker;
    };

    it('is not failed for a Docker that goes away while it still migrates after the window', async () => {
      const { probe } = answering(['silent']);

      assert.deepEqual(
        await loadWithDockerWait([])(goneAfter(15), 'gluesync-core-hub', {
          windowMs: 10,
          maxWaitMs: 5000,
          pollMs: 2,
          probe,
        }),
        { answer: 'silent' },
      );
    });

    it('fails when Docker goes away before it stayed up for the window', async () => {
      const { probe } = answering(['silent']);

      await assert.rejects(
        loadWithDockerWait([])(goneAfter(1), 'gluesync-core-hub', {
          windowMs: 1000,
          maxWaitMs: 5000,
          pollMs: 2,
          probe,
        }),
        /ECONNREFUSED/,
      );
    });

    it('can be rolled back when it crashes as a standby, which opens no database', async () => {
      const { probe } = answering(['standby']);

      await assert.rejects(
        verifyServiceStable(dockerSeeing([up, crashed]), 'gluesync-core-hub', {
          ...fast,
          probe,
        }),
        (error: Error) => !(error instanceof CoreHubKeptError),
      );
    });

    it('is not asked while its container is not running', async () => {
      const { probe, asked } = answering(['serving']);

      await assert.rejects(
        verifyServiceStable(
          dockerSeeing([
            { state: { Status: 'created', ExitCode: 0 }, restarts: 0 },
          ]),
          'gluesync-core-hub',
          { windowMs: 10, maxWaitMs: 40, pollMs: 5, probe },
        ),
        /did not become ready/,
      );
      assert.equal(asked.length, 0);
    });
  });

  describe('window from the environment', () => {
    const saved = process.env.UPDATE_VERIFY_SECONDS;
    afterEach(() => {
      if (saved === undefined) {
        delete process.env.UPDATE_VERIFY_SECONDS;
      } else {
        process.env.UPDATE_VERIFY_SECONDS = saved;
      }
    });

    it('UPDATE_VERIFY_SECONDS=0 disables the check', async () => {
      process.env.UPDATE_VERIFY_SECONDS = '0';
      const docker = {
        listContainers: async () => {
          throw new Error('must not be called');
        },
      } as unknown as Docker;
      await assert.doesNotReject(verifyServiceStable(docker, 'grafana'));
    });

    it('ignores a value that is not a number and keeps the default', async () => {
      process.env.UPDATE_VERIFY_SECONDS = 'soon';
      // Default window is 20s: the missing container is reported on the first poll.
      const docker = {
        listContainers: async () => [],
      } as unknown as Docker;
      await assert.rejects(
        verifyServiceStable(docker, 'grafana'),
        /no container found/,
      );
    });
  });
});
