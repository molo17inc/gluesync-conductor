import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it, mock } from 'node:test';

import {
  CONTROL_OPERATION_FILE,
  assertNoControlOperation,
  describeControlOperation,
  isControlOperation,
  readControlOperation,
  readControlOperationAsync,
  waitWhileControlOperation,
  watchControlOperation,
} from './controlOperation';
import { ControlOperationRunningError } from './controlOperation.errors';
import { RunningAction } from '../actionGate/actionGate.model';
import loadWithStubs from '../../testing/loadWithStubs';

const NOW = Date.parse('2026-12-21T10:00:00.000Z');

const folder = (): string => mkdtempSync(join(tmpdir(), 'control-op-'));

const marker = (
  fields: Readonly<Record<string, unknown>>,
  dir = folder(),
): string => {
  writeFileSync(join(dir, CONTROL_OPERATION_FILE), JSON.stringify(fields));
  return dir;
};

const ago = (seconds: number): string =>
  new Date(NOW - seconds * 1000).toISOString();

const read = (dir: string, env: Readonly<NodeJS.ProcessEnv> = {}) =>
  readControlOperation({ folder: () => dir, now: () => NOW, env });

// A look at the marker in `dir`, `seconds` after NOW by the Conductor's clock
const lookAt =
  (dir: string) =>
  (seconds: number): RunningAction | undefined =>
    readControlOperation({
      folder: () => dir,
      now: () => NOW + seconds * 1000,
      env: {},
    });

describe('readControlOperation', () => {
  it('is undefined when Gluesync Control left no marker', () => {
    assert.equal(read(folder()), undefined);
  });

  it('reports an update whose heartbeat is recent as a running action', () => {
    const dir = marker({
      operation: 'update',
      pid: 4242,
      startedAt: ago(600),
      heartbeatAt: ago(10),
    });

    assert.deepEqual(read(dir), {
      action: 'gluesync-control-update',
      ids: [],
      since: ago(600),
    });
  });

  it('ignores a marker whose heartbeat is older than two minutes (a Control that died)', () => {
    const dir = marker({
      operation: 'rollback',
      startedAt: ago(3600),
      heartbeatAt: ago(121),
    });

    assert.equal(read(dir), undefined);
  });

  it('takes the stale age from CONTROL_OPERATION_STALE_SECONDS', () => {
    const dir = marker({
      operation: 'restore',
      startedAt: ago(3600),
      heartbeatAt: ago(300),
    });

    assert.equal(
      read(dir, { CONTROL_OPERATION_STALE_SECONDS: '600' })?.action,
      'gluesync-control-restore',
    );
    assert.equal(
      read(dir, { CONTROL_OPERATION_STALE_SECONDS: '60' }),
      undefined,
    );
  });

  it('keeps the default stale age when the variable is not a positive number', () => {
    const dir = marker({ operation: 'update', heartbeatAt: ago(100) });

    assert.ok(read(dir, { CONTROL_OPERATION_STALE_SECONDS: 'soon' }));
    assert.ok(read(dir, { CONTROL_OPERATION_STALE_SECONDS: '0' }));
  });

  it('waits for nothing when CONTROL_OPERATION_WAIT is false', () => {
    const dir = marker({ operation: 'update', heartbeatAt: ago(1) });

    assert.equal(read(dir, { CONTROL_OPERATION_WAIT: 'false' }), undefined);
    assert.ok(read(dir, { CONTROL_OPERATION_WAIT: 'true' }));
  });

  it('counts a marker being written (not valid JSON yet) as held while the file is recent', () => {
    const dir = folder();
    const file = join(dir, CONTROL_OPERATION_FILE);
    writeFileSync(file, '{"operation":"upd');
    utimesSync(file, new Date(NOW - 5000), new Date(NOW - 5000));

    assert.deepEqual(read(dir), {
      action: 'gluesync-control-operation',
      ids: [],
      since: ago(5),
    });

    utimesSync(file, new Date(NOW - 600_000), new Date(NOW - 600_000));
    assert.equal(read(dir), undefined);
  });

  it('reads a marker with a byte order mark', () => {
    const dir = folder();
    writeFileSync(
      join(dir, CONTROL_OPERATION_FILE),
      `\uFEFF${JSON.stringify({ operation: 'update', heartbeatAt: ago(3) })}`,
    );

    assert.equal(read(dir)?.action, 'gluesync-control-update');
  });

  it('keeps only a plain operation name', () => {
    const dir = marker({
      operation: 'Update"; rm -rf /',
      heartbeatAt: ago(3),
    });

    assert.equal(read(dir)?.action, 'gluesync-control-operation');
  });

  it('counts a heartbeat from a clock a little ahead as recent', () => {
    const dir = marker({ operation: 'update', heartbeatAt: ago(-30) });

    assert.ok(read(dir));
  });

  it('ignores a marker held for longer than a day, though its heartbeat is recent (a Control that hangs)', () => {
    const dir = marker({
      operation: 'update',
      startedAt: ago(24 * 3600 + 1),
      heartbeatAt: ago(5),
    });

    assert.equal(read(dir), undefined);
    assert.equal(
      read(
        marker({
          operation: 'restore',
          startedAt: ago(20 * 3600),
          heartbeatAt: ago(5),
        }),
      )?.action,
      'gluesync-control-restore',
    );
    assert.equal(
      read(
        marker({
          operation: 'update',
          startedAt: ago(24 * 3600 - 60),
          heartbeatAt: ago(5),
        }),
      )?.action,
      'gluesync-control-update',
    );
  });

  it('takes the longest hold from CONTROL_OPERATION_MAX_HOLD_SECONDS', () => {
    const dir = marker({
      operation: 'restore',
      startedAt: ago(700),
      heartbeatAt: ago(5),
    });

    assert.equal(
      read(dir, { CONTROL_OPERATION_MAX_HOLD_SECONDS: '600' }),
      undefined,
    );
    assert.equal(
      read(dir, { CONTROL_OPERATION_MAX_HOLD_SECONDS: 'never' })?.action,
      'gluesync-control-restore',
    );
  });

  it('ignores a heartbeat further ahead than the stale age (a clock that was wrong while Control ran)', () => {
    const dir = marker({ operation: 'update', heartbeatAt: ago(-23 * 3600) });

    assert.equal(read(dir), undefined);
  });

  it('holds while it sees the heartbeat move, by its own clock, however far apart the two clocks are', () => {
    // Control's clock is an hour ahead of the Conductor's (a VM that drifted)
    const dir = marker({
      operation: 'update',
      startedAt: ago(-3600),
      heartbeatAt: ago(-3600),
    });
    const at = lookAt(dir);

    assert.equal(at(0), undefined);

    marker(
      { operation: 'update', startedAt: ago(-3600), heartbeatAt: ago(-3615) },
      dir,
    );
    assert.equal(at(15)?.action, 'gluesync-control-update');
    assert.equal(at(15 + 120)?.action, 'gluesync-control-update');
    assert.equal(at(15 + 121), undefined);
  });

  it('calls a heartbeat that stopped moving stale after the stale age by its own clock, though the clocks say recent', () => {
    // Control's clock is 100 s ahead: by the clocks alone its last heartbeat
    // would look recent for 220 s
    const dir = marker({ operation: 'rollback', heartbeatAt: ago(-90) });
    const at = lookAt(dir);

    assert.ok(at(0));
    marker({ operation: 'rollback', heartbeatAt: ago(-100) }, dir);
    assert.ok(at(10));
    assert.ok(at(130));
    assert.equal(at(131), undefined);
  });

  it('does not count a heartbeat that moves back as a beat', () => {
    const dir = marker({ operation: 'update', heartbeatAt: ago(200) });
    const at = lookAt(dir);

    assert.equal(at(0), undefined);
    marker({ operation: 'update', heartbeatAt: ago(300) }, dir);
    assert.equal(at(1), undefined);
  });

  it('forgets the heartbeat of a marker that is gone: a new one is judged by the clocks first', () => {
    const dir = marker({ operation: 'update', heartbeatAt: ago(-3600) });
    const at = lookAt(dir);

    at(0);
    marker({ operation: 'update', heartbeatAt: ago(-3615) }, dir);
    assert.ok(at(15));

    rmSync(join(dir, CONTROL_OPERATION_FILE));
    assert.equal(at(16), undefined);

    marker({ operation: 'restore', heartbeatAt: ago(-3700) }, dir);
    assert.equal(at(17), undefined);
  });
});

describe('readControlOperationAsync', () => {
  const readAsync = (dir: string, env: Readonly<NodeJS.ProcessEnv> = {}) =>
    readControlOperationAsync({ folder: () => dir, now: () => NOW, env });

  it('judges the marker as readControlOperation does, without blocking on the file', async () => {
    assert.equal(await readAsync(folder()), undefined);
    assert.deepEqual(
      await readAsync(
        marker({
          operation: 'update',
          startedAt: ago(60),
          heartbeatAt: ago(10),
        }),
      ),
      { action: 'gluesync-control-update', ids: [], since: ago(60) },
    );
    assert.equal(
      await readAsync(
        marker({
          operation: 'update',
          startedAt: ago(600),
          heartbeatAt: ago(300),
        }),
      ),
      undefined,
    );
    assert.equal(
      await readAsync(
        marker({
          operation: 'update',
          startedAt: ago(25 * 3600),
          heartbeatAt: ago(5),
        }),
      ),
      undefined,
    );
    assert.equal(
      await readAsync(marker({ operation: 'update', heartbeatAt: ago(5) }), {
        CONTROL_OPERATION_WAIT: 'false',
      }),
      undefined,
    );
  });

  it('shares the beats it sees with readControlOperation: a beat seen in the background holds the next entry of the gate', async () => {
    const dir = marker({ operation: 'update', heartbeatAt: ago(-3600) });
    const options = (seconds: number) => ({
      folder: () => dir,
      now: () => NOW + seconds * 1000,
      env: {},
    });

    assert.equal(await readControlOperationAsync(options(0)), undefined);
    marker({ operation: 'update', heartbeatAt: ago(-3615) }, dir);
    assert.ok(await readControlOperationAsync(options(15)));
    assert.equal(
      readControlOperation(options(20))?.action,
      'gluesync-control-update',
    );
  });

  it('judges a marker it can see but not read by its modification time', async () => {
    const dir = folder();
    const file = join(dir, CONTROL_OPERATION_FILE);
    mkdirSync(file);
    utimesSync(file, new Date(NOW - 5000), new Date(NOW - 5000));

    assert.equal((await readAsync(dir))?.action, 'gluesync-control-operation');
  });
});

describe('readControlOperation with a marker it cannot read', () => {
  // A fresh copy of the module (its log state is per module) with a logger that records
  const load = () => {
    const lines: Array<Readonly<{ level: string; message: string }>> = [];
    const record =
      (level: string) =>
      (...args: ReadonlyArray<unknown>): void => {
        lines.push({ level, message: String(args[args.length - 1]) });
      };
    const subject = loadWithStubs<{
      readControlOperation: typeof readControlOperation;
    }>(resolve(__dirname, './controlOperation'), {
      [resolve(__dirname, '../../utils/logger')]: {
        getLogger: () => ({ info: record('info'), warn: record('warn') }),
      },
    });
    return { subject, lines };
  };

  it('judges a marker it can see but not read by its modification time, and warns once', () => {
    const { subject, lines } = load();
    const dir = folder();
    const file = join(dir, CONTROL_OPERATION_FILE);
    mkdirSync(file);
    utimesSync(file, new Date(NOW - 5000), new Date(NOW - 5000));
    const look = () =>
      subject.readControlOperation({
        folder: () => dir,
        now: () => NOW,
        env: {},
      });

    assert.equal(look()?.action, 'gluesync-control-operation');
    assert.equal(look()?.action, 'gluesync-control-operation');
    assert.equal(
      lines.filter(line => line.message.includes('cannot be read')).length,
      1,
    );

    utimesSync(file, new Date(NOW - 600_000), new Date(NOW - 600_000));
    assert.equal(look(), undefined);
  });

  it('does not say that Control has finished when it cannot look for the marker, and warns once', () => {
    const { subject, lines } = load();
    const notAFolder = join(folder(), 'a-file');
    writeFileSync(notAFolder, '');
    const look = () =>
      subject.readControlOperation({
        folder: () => notAFolder,
        now: () => NOW,
        env: {},
      });

    assert.equal(look(), undefined);
    assert.equal(look(), undefined);
    assert.equal(look(), undefined);
    assert.deepEqual(
      lines.map(line => line.level),
      ['warn'],
      JSON.stringify(lines),
    );
    assert.match(lines[0]?.message ?? '', /cannot be read/);
  });
});

describe('assertNoControlOperation', () => {
  it('throws ControlOperationRunningError naming the operation while Control holds the install', () => {
    const dir = marker({
      operation: 'restore',
      startedAt: ago(30),
      heartbeatAt: ago(5),
    });

    assert.throws(
      () =>
        assertNoControlOperation('docker-compose.yml', {
          folder: () => dir,
          now: () => NOW,
          env: {},
        }),
      (error: unknown) => {
        assert.ok(error instanceof ControlOperationRunningError);
        assert.equal(error.operation, 'restore');
        assert.equal(error.since, ago(30));
        assert.match(
          error.message,
          /docker-compose\.yml cannot be used now: Gluesync Control is running a restore/,
        );
        return true;
      },
    );
  });

  it('lets the write go on when nothing is held', () => {
    assert.doesNotThrow(() =>
      assertNoControlOperation('docker-compose.yml', {
        folder,
        now: () => NOW,
        env: {},
      }),
    );
  });
});

describe('describeControlOperation', () => {
  it('names Gluesync Control and the operation', () => {
    const running: RunningAction = {
      action: 'gluesync-control-rollback',
      ids: [],
      since: '2026-12-21T10:00:00.000Z',
    };

    assert.equal(isControlOperation(running), true);
    assert.equal(
      describeControlOperation(running),
      'Gluesync Control is running a rollback on this server (started at 2026-12-21T10:00:00.000Z); try again when it has finished (if Gluesync Control no longer runs, remove .gluesync-control-operation.json from the install folder)',
    );
    assert.equal(
      isControlOperation({ action: 'update', ids: [], since: '' }),
      false,
    );
  });
});

describe('waitWhileControlOperation', () => {
  it('returns at once when nothing is held', async () => {
    const waits: RunningAction[] = [];

    await waitWhileControlOperation({
      read: () => undefined,
      onWait: running => waits.push(running),
      pause: async () => assert.fail('no pause expected'),
    });

    assert.equal(waits.length, 0);
  });

  it('waits until the marker is gone, and says so once', async () => {
    const held: RunningAction = {
      action: 'gluesync-control-update',
      ids: [],
      since: ago(60),
    };
    const reads = new Map<string, number>([['count', 0]]);
    const waits: RunningAction[] = [];

    await waitWhileControlOperation({
      read: () => {
        const count = (reads.get('count') ?? 0) + 1;
        reads.set('count', count);
        return count <= 3 ? held : undefined;
      },
      onWait: running => waits.push(running),
      pause: async () => undefined,
    });

    assert.equal(reads.get('count'), 4);
    assert.deepEqual(waits, [held]);
  });

  it('watches a marker the clocks call stale for a beat before it lets startup go on, and waits once it beats', async () => {
    const clock = new Map([['now', NOW]]);
    const held: RunningAction = {
      action: 'gluesync-control-restore',
      ids: [],
      since: ago(60),
    };
    // Stale by the clocks at the first two looks, then seen beating once
    const answers = [undefined, undefined, held, undefined];
    const looks = new Map([['count', 0]]);
    const waits: RunningAction[] = [];

    await waitWhileControlOperation({
      read: () => {
        const count = looks.get('count') ?? 0;
        looks.set('count', count + 1);
        return answers[count];
      },
      onWait: running => waits.push(running),
      pause: async () => {
        clock.set('now', (clock.get('now') ?? NOW) + 2000);
      },
      watchForBeatMs: 20_000,
      unproven: () => (looks.get('count') ?? 0) < 3,
      now: () => clock.get('now') ?? NOW,
    });

    assert.equal(looks.get('count'), 4);
    assert.deepEqual(waits, [held]);
  });

  it('lets startup go on once a marker the clocks call stale has not beaten for the whole watch', async () => {
    const clock = new Map([['now', NOW]]);
    const looks = new Map([['count', 0]]);

    await waitWhileControlOperation({
      read: () => {
        looks.set('count', (looks.get('count') ?? 0) + 1);
        return undefined;
      },
      pause: async () => {
        clock.set('now', (clock.get('now') ?? NOW) + 2000);
      },
      watchForBeatMs: 20_000,
      unproven: () => true,
      now: () => clock.get('now') ?? NOW,
    });

    // At 0, 2, ..., 20 s
    assert.equal(looks.get('count'), 11);
  });

  it('does not watch for a beat when there is no marker', async () => {
    await waitWhileControlOperation({
      read: () => undefined,
      pause: async () => assert.fail('no pause expected'),
      watchForBeatMs: 20_000,
      unproven: () => false,
    });
  });

  it('waits through many looks without calling itself', async () => {
    const looks = new Map([['count', 0]]);

    await waitWhileControlOperation({
      read: () => {
        const count = (looks.get('count') ?? 0) + 1;
        looks.set('count', count);
        return count <= 20_000
          ? { action: 'gluesync-control-update', ids: [], since: ago(60) }
          : undefined;
      },
      pause: async () => undefined,
    });

    assert.equal(looks.get('count'), 20_001);
  });

  it('reads the marker without blocking by default', async () => {
    const dir = marker({
      operation: 'update',
      heartbeatAt: new Date().toISOString(),
    });
    const looks = new Map<string, number>([['count', 0]]);

    await waitWhileControlOperation({
      read: async () => {
        looks.set('count', (looks.get('count') ?? 0) + 1);
        return (looks.get('count') ?? 0) <= 2
          ? readControlOperationAsync({ folder: () => dir })
          : undefined;
      },
      pause: async () => undefined,
    });

    assert.equal(looks.get('count'), 3);
  });
});

describe('watchControlOperation', () => {
  // Lets the look a timer started run to its end: its read, its catch and the next timer
  const settle = async (): Promise<void> => {
    await new Promise(setImmediate);
    await new Promise(setImmediate);
  };

  it('looks at the marker in the background until stopped, and keeps looking after a failed look', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const looks = new Map([['count', 0]]);
      const watch = watchControlOperation({
        read: async () => {
          const count = (looks.get('count') ?? 0) + 1;
          looks.set('count', count);
          if (count === 1) {
            throw new Error('folder not mounted yet');
          }
        },
        everyMs: 5000,
      });

      await settle();
      assert.equal(looks.get('count'), 0);

      mock.timers.tick(5000);
      await settle();
      mock.timers.tick(5000);
      await settle();
      mock.timers.tick(5000);
      await settle();
      assert.equal(looks.get('count'), 3);

      watch.stop();
      mock.timers.tick(5000);
      await settle();
      mock.timers.tick(5000);
      await settle();
      assert.equal(looks.get('count'), 3);
    } finally {
      mock.timers.reset();
    }
  });
});
