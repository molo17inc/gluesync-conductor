import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import type { SessionTouch } from '../pipelineMaintenance/coreHubPipelinesApi.model';
import {
  CoreHubApiError,
  CoreHubUnreachableError,
} from '../pipelineMaintenance/pipelineMaintenance.errors';
import startCoreHubKeepalive, {
  DEFAULT_KEEPALIVE_SECONDS,
  keepaliveIntervalMs,
} from './coreHubKeepalive';

const recorder = () => {
  const lines: { level: string; msg: string }[] = [];
  const at =
    (level: string) =>
    (msg: string): void => {
      lines.push({ level, msg });
    };
  return {
    lines,
    logger: { info: at('info'), warn: at('warn'), debug: at('debug') } as never,
  };
};

const apiAnswering = (...answers: ReadonlyArray<SessionTouch | Error>) => {
  const calls: string[] = [];
  return {
    calls,
    api: {
      touchSession: async () => {
        const answer = answers[calls.length] ?? 'alive';
        calls.push('touch');
        if (answer instanceof Error) {
          throw answer;
        }
        return answer;
      },
    },
  };
};

const saved = process.env.COREHUB_KEEPALIVE_INTERVAL_SECONDS;

describe('coreHubKeepalive', () => {
  afterEach(() => {
    if (saved === undefined) {
      delete process.env.COREHUB_KEEPALIVE_INTERVAL_SECONDS;
    } else {
      process.env.COREHUB_KEEPALIVE_INTERVAL_SECONDS = saved;
    }
  });

  it('touches the session on every tick and logs nothing while the token works', async () => {
    const { api, calls } = apiAnswering('alive', 'alive');
    const { lines, logger } = recorder();
    const keepalive = startCoreHubKeepalive({ api, logger, intervalMs: 0 });

    await keepalive.tick();
    await keepalive.tick();

    assert.equal(calls.length, 2);
    assert.deepEqual(lines, []);
  });

  it('says when a refused token was renewed, and warns when no new one came', async () => {
    const { api } = apiAnswering('renewed', 'not-renewed');
    const { lines, logger } = recorder();
    const keepalive = startCoreHubKeepalive({ api, logger, intervalMs: 0 });

    await keepalive.tick();
    await keepalive.tick();

    assert.deepEqual(
      lines.map(l => l.level),
      ['info', 'warn'],
    );
    assert.match(lines[0].msg, /new token received/);
    assert.match(lines[1].msg, /gave no new one yet/);
  });

  it('a Core Hub that does not answer is a debug line, any other error a warning; neither throws', async () => {
    const { api } = apiAnswering(
      new CoreHubUnreachableError('Core Hub unreachable (ECONNREFUSED)'),
      new CoreHubApiError(
        'keeping the Core Hub session alive: Core Hub answered 500',
        500,
      ),
    );
    const { lines, logger } = recorder();
    const keepalive = startCoreHubKeepalive({ api, logger, intervalMs: 0 });

    await keepalive.tick();
    await keepalive.tick();

    assert.deepEqual(
      lines.map(l => l.level),
      ['debug', 'warn'],
    );
  });

  it('after two renewals in a row stops renewing until the token works, or 12 checks passed', async () => {
    const asked: Array<boolean | undefined> = [];
    const answer = (renew?: boolean): SessionTouch =>
      renew === false ? 'refused' : 'renewed';
    const api = {
      touchSession: async (options?: Readonly<{ renew?: boolean }>) => {
        asked.push(options?.renew);
        return answer(options?.renew);
      },
    };
    const { lines, logger } = recorder();
    const keepalive = startCoreHubKeepalive({ api, logger, intervalMs: 0 });

    // Core Hub refuses every token: 2 renewals, 12 checks without, 2 again
    await Array.from({ length: 16 }).reduce(
      (previous: Promise<void>) => previous.then(() => keepalive.tick()),
      Promise.resolve(),
    );

    assert.deepEqual(asked, [
      true,
      true,
      ...Array.from({ length: 12 }, () => false),
      true,
      true,
    ]);
    assert.equal(
      lines.filter(l => /stops renewing/.test(l.msg)).length,
      1,
      'one warning per pause, not one per check',
    );
  });

  it('a working token ends the pause at once', async () => {
    const asked: Array<boolean | undefined> = [];
    const answers: SessionTouch[] = [
      'renewed',
      'renewed',
      'refused',
      'alive',
      'renewed',
    ];
    const api = {
      touchSession: async (options?: Readonly<{ renew?: boolean }>) => {
        asked.push(options?.renew);
        return answers[asked.length - 1];
      },
    };
    const keepalive = startCoreHubKeepalive({
      api,
      logger: recorder().logger,
      intervalMs: 0,
    });

    await answers.reduce(
      (previous: Promise<void>) => previous.then(() => keepalive.tick()),
      Promise.resolve(),
    );

    // The check that finds the token working is itself sent without renewal
    assert.deepEqual(asked, [true, true, false, false, true]);
  });

  it('a tick while one is running does nothing', async () => {
    const gate = new Map<'open', () => void>();
    const calls: string[] = [];
    const api = {
      touchSession: () =>
        new Promise<SessionTouch>(resolve => {
          calls.push('touch');
          gate.set('open', () => resolve('alive'));
        }),
    };
    const keepalive = startCoreHubKeepalive({
      api,
      logger: recorder().logger,
      intervalMs: 0,
    });

    const first = keepalive.tick();
    await keepalive.tick();
    gate.get('open')?.();
    await first;

    assert.equal(calls.length, 1);
  });

  it('ticks on its own every interval until stopped', async () => {
    // Mocked timers: real ones made this flaky under the full suite's load
    mock.timers.enable({ apis: ['setInterval'] });
    try {
      const { api, calls } = apiAnswering();
      const keepalive = startCoreHubKeepalive({
        api,
        logger: recorder().logger,
        intervalMs: 1000,
      });
      const settle = () =>
        new Promise(resolve => {
          setImmediate(resolve);
        });

      mock.timers.tick(999);
      await settle();
      assert.equal(calls.length, 0, 'nothing before the first interval');
      mock.timers.tick(1);
      await settle();
      mock.timers.tick(1000);
      await settle();
      assert.equal(calls.length, 2, 'one tick per interval');

      keepalive.stop();
      mock.timers.tick(5000);
      await settle();
      assert.equal(calls.length, 2, 'no tick after stop()');
    } finally {
      mock.timers.reset();
    }
  });

  it('COREHUB_KEEPALIVE_INTERVAL_SECONDS sets the interval, 0 turns it off, garbage keeps the default', () => {
    delete process.env.COREHUB_KEEPALIVE_INTERVAL_SECONDS;
    assert.equal(keepaliveIntervalMs(), DEFAULT_KEEPALIVE_SECONDS * 1000);
    process.env.COREHUB_KEEPALIVE_INTERVAL_SECONDS = '60';
    assert.equal(keepaliveIntervalMs(), 60_000);
    process.env.COREHUB_KEEPALIVE_INTERVAL_SECONDS = '0';
    assert.equal(keepaliveIntervalMs(), 0);
    process.env.COREHUB_KEEPALIVE_INTERVAL_SECONDS = 'soon';
    assert.equal(keepaliveIntervalMs(), DEFAULT_KEEPALIVE_SECONDS * 1000);
  });
});
