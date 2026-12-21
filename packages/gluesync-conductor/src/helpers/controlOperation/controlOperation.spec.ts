import assert from 'node:assert/strict';
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  CONTROL_OPERATION_FILE,
  describeControlOperation,
  isControlOperation,
  readControlOperation,
  waitWhileControlOperation,
} from './controlOperation';
import { RunningAction } from '../actionGate/actionGate.model';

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
      'Gluesync Control is running a rollback on this server (started at 2026-12-21T10:00:00.000Z); try again when it has finished',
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
});
