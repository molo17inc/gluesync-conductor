import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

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
    const { api, calls } = apiAnswering();
    const keepalive = startCoreHubKeepalive({
      api,
      logger: recorder().logger,
      intervalMs: 10,
    });

    await new Promise(resolve => {
      setTimeout(resolve, 60);
    });
    keepalive.stop();
    const seen = calls.length;
    await new Promise(resolve => {
      setTimeout(resolve, 40);
    });

    assert.ok(seen >= 2, `ticked ${seen} times in 60 ms`);
    assert.equal(calls.length, seen, 'no tick after stop()');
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
