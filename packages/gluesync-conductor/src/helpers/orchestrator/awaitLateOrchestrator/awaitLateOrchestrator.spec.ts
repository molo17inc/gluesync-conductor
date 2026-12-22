import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import type Docker from 'dockerode';

import loadWithStubs from '../../../testing/loadWithStubs';
import type { AwaitLateOrchestrator } from './awaitLateOrchestrator.model';

const here = (p: string): string => path.resolve(__dirname, p);

const load = (mode: unknown) => {
  const decisions: string[] = [];
  const warnings: string[] = [];
  const awaitLate = loadWithStubs<{ default: AwaitLateOrchestrator }>(
    here('./awaitLateOrchestrator'),
    {
      [here('../awaitDecidedOrchestrator/awaitDecidedOrchestrator')]: {
        default: async () => {
          decisions.push('asked');
          return mode;
        },
      },
      [here('../../../utils/logger')]: {
        getLogger: () => ({ warn: (line: string) => warnings.push(line) }),
      },
    },
  ).default;

  return { awaitLate, decisions, warnings };
};

const refused = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });

// Fails `failures` times, then answers
const dockerAfter = (failures: number, error: Error = refused) => {
  const asked: number[] = [];
  const docker = {
    version: async () => {
      asked.push(asked.length);
      if (asked.length <= failures) {
        throw error;
      }
      return {};
    },
  } as unknown as Docker;

  return { docker, asked };
};

const pauses = () => {
  const sleeps: number[] = [];

  return {
    sleeps,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
  };
};

describe('awaitLateOrchestrator', () => {
  it('waits for Docker however long it takes, less and less often', async () => {
    const { awaitLate, decisions, warnings } = load({ mode: 'compose' });
    const { docker, asked } = dockerAfter(200);
    const { sleeps, sleep } = pauses();

    assert.deepEqual(await awaitLate(docker, { sleep }), { mode: 'compose' });
    assert.equal(asked.length, 201);
    assert.deepEqual(
      sleeps.slice(0, 5),
      [5000, 10_000, 20_000, 40_000, 60_000],
    );
    assert.equal(Math.max(...sleeps), 60_000);
    assert.equal(decisions.length, 1);
    // Said once, not at every question
    assert.equal(warnings.length, 1);
  });

  it('ends when Docker answers and no mode can be decided', async () => {
    const { awaitLate, decisions } = load(undefined);
    const { sleeps, sleep } = pauses();

    assert.equal(await awaitLate(dockerAfter(0).docker, { sleep }), undefined);
    assert.equal(decisions.length, 1);
    assert.deepEqual(sleeps, []);
  });

  it('takes an error of the engine as an answer', async () => {
    const { awaitLate } = load({ mode: 'compose' });
    const { sleeps, sleep } = pauses();
    const broken = Object.assign(new Error('server error'), {
      statusCode: 500,
    });

    assert.deepEqual(
      await awaitLate(dockerAfter(1, broken).docker, { sleep }),
      { mode: 'compose' },
    );
    assert.deepEqual(sleeps, []);
  });
});
