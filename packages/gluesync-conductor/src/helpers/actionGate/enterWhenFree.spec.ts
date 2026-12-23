import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

import {
  ActionKey,
  ActionOutcome,
  GateEntry,
  RunningAction,
} from './actionGate.model';
import * as controlOperation from '../controlOperation/controlOperation';
import loadWithStubs from '../../testing/loadWithStubs';

type Body = Readonly<{ done: boolean }>;

const SINCE = '2026-12-21T10:00:00.000Z';
const CONTROL: RunningAction = {
  action: 'gluesync-control-update',
  ids: [],
  since: SINCE,
};
const KEY: ActionKey = { action: 'startup-heal', ids: [] };
const DONE: ActionOutcome<Body> = { statusCode: 200, body: { done: true } };

// A gate busy with `running` for the first `busy` entries, free after
const gate = (running: RunningAction, busy: number) => {
  const entries = new Map<'count', number>([['count', 0]]);
  const enter = (
    _key: ActionKey,
    perform: () => Promise<ActionOutcome<Body>>,
  ): GateEntry<Body> => {
    const count = (entries.get('count') ?? 0) + 1;
    entries.set('count', count);
    return count <= busy
      ? { kind: 'busy', running }
      : { kind: 'started', outcome: perform() };
  };
  return { enter, entries };
};

const load = (waits: Array<'waited'>) =>
  loadWithStubs<{ default: typeof import('./enterWhenFree').default }>(
    resolve(__dirname, './enterWhenFree'),
    {
      [resolve(__dirname, '../controlOperation/controlOperation')]: {
        ...controlOperation,
        waitWhileControlOperation: async () => {
          waits.push('waited');
        },
      },
    },
  ).default;

describe('enterWhenFree', () => {
  it('hands the running action to the pause', async () => {
    const { enter } = gate(CONTROL, 2);
    const seen: RunningAction[] = [];
    const enterWhenFree = load([]);

    const outcome = await enterWhenFree(enter, KEY, async () => DONE, {
      pause: async running => {
        seen.push(running);
      },
    });

    assert.deepEqual(outcome, DONE);
    assert.deepEqual(seen, [CONTROL, CONTROL]);
  });

  it('waits out Gluesync Control with reads that do not block, then enters', async () => {
    const waits: Array<'waited'> = [];
    const { enter, entries } = gate(CONTROL, 1);
    const enterWhenFree = load(waits);

    const outcome = await enterWhenFree(enter, KEY, async () => DONE);

    assert.deepEqual(outcome, DONE);
    assert.deepEqual(waits, ['waited']);
    assert.equal(entries.get('count'), 2);
  });
});
