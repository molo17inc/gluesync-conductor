import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import createPipelineResumeWatcher, {
  requestPipelineResume,
  setPipelineResumeWatcher,
} from './pipelineResumeWatcher';
import { ResumeAttempt } from './pipelineResumeWatcher.model';

// A fake Core Hub link and paused-pipelines file: the waits are recorded, not
// slept, so nothing here waits for real time
const world = (
  overrides: Partial<Parameters<typeof createPipelineResumeWatcher>[0]> = {},
) => {
  const w = {
    paused: ['p1'] as string[],
    connected: false,
    listeners: new Set<() => void>(),
    sleeps: [] as number[],
    attempts: 0,
    // What Core Hub does with an exit call: true takes the pipeline out
    exitWorks: () => true,
    busy: () => false,
  };
  const connect = () => {
    w.connected = true;
    [...w.listeners].forEach(listener => listener());
  };
  const resumeExclusively = async (): Promise<ResumeAttempt> => {
    w.attempts += 1;
    if (w.busy()) {
      return undefined;
    }
    if (w.exitWorks()) {
      const resumed = w.paused;
      w.paused = [];
      return { resumed, notResumed: [] };
    }
    return { resumed: [], notResumed: w.paused };
  };
  const watcher = createPipelineResumeWatcher({
    hasPausedPipelines: async () => w.paused.length > 0,
    isCoreHubConnected: () => w.connected,
    onCoreHubConnected: listener => {
      w.listeners.add(listener);
      return () => {
        w.listeners.delete(listener);
      };
    },
    resumeExclusively,
    sleep: async ms => {
      w.sleeps.push(ms);
    },
    retryDelayMs: 10_000,
    maxRetryDelayMs: 60_000,
    ...overrides,
  });
  return { w, connect, watcher };
};

// Lets the fire-and-forget rounds started by events run to their end
const settle = async (): Promise<void> => {
  await new Promise(resolve => {
    setImmediate(resolve);
  });
  await new Promise(resolve => {
    setImmediate(resolve);
  });
};

describe('pipelineResumeWatcher', () => {
  it('does nothing when no update left pipelines paused', async () => {
    const { w, watcher } = world();
    w.paused = [];
    w.connected = true;
    await watcher.trigger('startup');
    assert.equal(w.attempts, 0);
  });

  it('resumes at once when Core Hub is connected', async () => {
    const { w, watcher } = world();
    w.connected = true;
    await watcher.trigger('startup');
    assert.deepEqual(w.paused, []);
    assert.equal(w.attempts, 1);
  });

  it('GS-1567: Core Hub back after more than 30 minutes still gets its pipelines resumed', async () => {
    const { w, connect, watcher } = world();
    watcher.start();
    await settle();
    // Core Hub is down: nothing is tried and nothing gives up
    assert.equal(w.attempts, 0);
    assert.deepEqual(w.paused, ['p1']);

    // Core Hub answers again, however much later: its handshake resumes them.
    // Nothing ran meanwhile, so there is no deadline to run out
    assert.deepEqual(w.sleeps, []);
    connect();
    await settle();
    assert.deepEqual(w.paused, []);
    assert.equal(w.attempts, 1);
    watcher.stop();
  });

  it('keeps trying, backing off, while Core Hub is connected and refuses the exit', async () => {
    const { w, watcher } = world();
    w.connected = true;
    const refusals = { left: 5 };
    w.exitWorks = () => {
      refusals.left -= 1;
      return refusals.left < 0;
    };
    await watcher.trigger('update-finished');
    assert.deepEqual(w.paused, []);
    assert.equal(w.attempts, 6);
    assert.deepEqual(w.sleeps, [10_000, 20_000, 40_000, 60_000, 60_000]);
  });

  it('waits out another container action holding the lock', async () => {
    const { w, watcher } = world();
    w.connected = true;
    const busyFor = { attempts: 2 };
    w.busy = () => {
      busyFor.attempts -= 1;
      return busyFor.attempts >= 0;
    };
    await watcher.trigger('update-finished');
    assert.deepEqual(w.paused, []);
    assert.equal(w.attempts, 3);
  });

  it('stops when the link drops, and resumes at the next handshake', async () => {
    const { w, connect, watcher } = world();
    watcher.start();
    w.connected = true;
    w.exitWorks = () => {
      // Core Hub goes away again while the exit is refused
      w.connected = false;
      return false;
    };
    await watcher.trigger('core-hub-connected');
    assert.deepEqual(w.paused, ['p1']);
    assert.equal(w.attempts, 1);

    w.exitWorks = () => true;
    connect();
    await settle();
    assert.deepEqual(w.paused, []);
    assert.equal(w.attempts, 2);
    watcher.stop();
  });

  it('a request during an attempt makes one more attempt at once', async () => {
    // The first attempt is still running when the request comes
    const first = new Map<'release', () => void>();
    const calls = { count: 0 };
    const resumeExclusively = async () => {
      calls.count += 1;
      if (calls.count === 1) {
        await new Promise<void>(resolve => {
          first.set('release', resolve);
        });
        return { resumed: [], notResumed: ['p1'] };
      }
      return { resumed: ['p1'], notResumed: [] };
    };
    const { w, watcher } = world({ resumeExclusively });
    w.connected = true;
    const round = watcher.trigger('startup');
    await settle();
    assert.ok(first.has('release'));
    const second = watcher.trigger('core-hub-connected');
    first.get('release')?.();
    await Promise.all([round, second]);
    assert.equal(calls.count, 2);
    // No wait before the second attempt: the request asked for it at once
    assert.deepEqual(w.sleeps, []);
  });

  it('stops after maxAttemptsPerRound while Core Hub refuses, and starts again at the next handshake', async () => {
    const { w, connect, watcher } = world({ maxAttemptsPerRound: 3 });
    w.connected = true;
    w.exitWorks = () => false;
    watcher.start();
    await settle();
    assert.equal(w.attempts, 3);
    assert.deepEqual(w.sleeps, [10_000, 20_000]);
    assert.deepEqual(w.paused, ['p1']);

    w.exitWorks = () => true;
    connect();
    await settle();
    assert.deepEqual(w.paused, []);
    assert.equal(w.attempts, 4);
    watcher.stop();
  });

  it('with resumeOnReconnect false only start and updates ask, not handshakes', async () => {
    const { w, connect, watcher } = world({ resumeOnReconnect: false });
    watcher.start();
    await settle();
    assert.equal(w.listeners.size, 0);
    connect();
    await settle();
    assert.equal(w.attempts, 0);
    await watcher.trigger('update-finished');
    assert.deepEqual(w.paused, []);
  });

  it('a handshake during the wait between two attempts ends the wait', async () => {
    const { w } = world();
    w.connected = true;
    w.exitWorks = () => false;
    const listeners = new Set<() => void>();
    const watcher = createPipelineResumeWatcher({
      hasPausedPipelines: async () => w.paused.length > 0,
      isCoreHubConnected: () => w.connected,
      onCoreHubConnected: listener => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      resumeExclusively: async () => {
        w.attempts += 1;
        if (w.exitWorks()) {
          w.paused = [];
          return { resumed: ['p1'], notResumed: [] };
        }
        return { resumed: [], notResumed: ['p1'] };
      },
      // A wait that never ends by itself: only a new request can end it
      sleep: () =>
        new Promise<void>(() => {
          // never resolves
        }),
    });
    watcher.start();
    await settle();
    assert.equal(w.attempts, 1);
    w.exitWorks = () => true;
    [...listeners].forEach(listener => listener());
    await settle();
    assert.deepEqual(w.paused, []);
    assert.equal(w.attempts, 2);
    watcher.stop();
  });

  it('a failing attempt is retried, never thrown', async () => {
    const { w } = world();
    w.connected = true;
    const failures = { left: 1 };
    const watcher = createPipelineResumeWatcher({
      hasPausedPipelines: async () => w.paused.length > 0,
      isCoreHubConnected: () => true,
      onCoreHubConnected: () => () => undefined,
      resumeExclusively: async () => {
        failures.left -= 1;
        if (failures.left >= 0) {
          throw new Error('lock exploded');
        }
        w.paused = [];
        return { resumed: ['p1'], notResumed: [] };
      },
      sleep: async () => undefined,
    });
    await watcher.trigger('startup');
    assert.deepEqual(w.paused, []);
  });

  it('stop unsubscribes from the handshakes', async () => {
    const { w, watcher } = world();
    watcher.start();
    assert.equal(w.listeners.size, 1);
    watcher.stop();
    assert.equal(w.listeners.size, 0);
  });

  it('requestPipelineResume asks the process watcher, and is a no-op without one', async () => {
    setPipelineResumeWatcher(undefined);
    requestPipelineResume('update-finished');

    const { w, watcher } = world();
    w.connected = true;
    setPipelineResumeWatcher(watcher);
    requestPipelineResume('update-finished');
    await settle();
    assert.deepEqual(w.paused, []);
    setPipelineResumeWatcher(undefined);
  });
});
