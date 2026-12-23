import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import type Docker from 'dockerode';

import loadWithStubs from '../../testing/loadWithStubs';
import { CoreHubKeptError } from '../coreHubAnswer/coreHubAnswer.errors';
import type { CoreHubAnswer } from '../coreHubAnswer/coreHubAnswer.model';
import type { KeepRecoveredCoreHub } from './keepRecoveredCoreHub.model';

const here = (p: string): string => path.resolve(__dirname, p);
const HUB = 'gluesync-core-hub';
const crash = new Error('it crashed');
const before = { [HUB]: 'old@1' };

const load = (
  setup: Readonly<{
    answer?: CoreHubAnswer;
    off?: boolean;
    databaseOpen?: boolean;
  }>,
) =>
  loadWithStubs<{ default: KeepRecoveredCoreHub }>(
    here('./keepRecoveredCoreHub'),
    {
      [here('../coreHubAnswer/coreHubAnswer')]: {
        default: async () =>
          setup.off ? undefined : async () => setup.answer ?? 'silent',
        containerAddresses: () => ['172.18.0.5'],
        hadOpenedDatabase: async () => setup.databaseOpen ?? false,
      },
      [here('../../utils/logger')]: {
        getLogger: () => ({ warn: () => undefined }),
      },
    },
  ).default;

const dockerWith = (id: string, state = 'running'): Docker =>
  ({
    listContainers: async () => [{ Id: id, ImageID: '1', State: state }],
    getContainer: () => ({ inspect: async () => ({}) }),
  }) as unknown as Docker;

describe('keepRecoveredCoreHub', () => {
  it('keeps a Core Hub that answers by now', async () => {
    const reason = await load({ answer: 'serving' })(
      dockerWith('new'),
      HUB,
      crash,
      before,
    );
    assert.ok(reason instanceof CoreHubKeptError);
    assert.match(reason.message, /^it crashed\. .*not rolled back$/);
  });

  it('keeps one whose log says that its database was open', async () => {
    assert.ok(
      (await load({ databaseOpen: true })(
        dockerWith('new'),
        HUB,
        crash,
        before,
      )) instanceof CoreHubKeptError,
    );
  });

  it('leaves a Core Hub that still does not answer to the rollback', async () => {
    assert.equal(await load({})(dockerWith('new'), HUB, crash, before), crash);
    assert.equal(
      await load({ answer: 'serving' })(
        dockerWith('new', 'restarting'),
        HUB,
        crash,
        before,
      ),
      crash,
    );
  });

  // A pull that failed: the previous version runs, and answers
  it('is not fooled by the previous version', async () => {
    const keep = load({ answer: 'serving' });
    assert.equal(await keep(dockerWith('old'), HUB, crash, before), crash);
    assert.equal(await keep(dockerWith('new'), HUB, crash, undefined), crash);
  });

  it('does nothing when the question is turned off', async () => {
    assert.equal(
      await load({ off: true, answer: 'serving' })(
        dockerWith('new'),
        HUB,
        crash,
        before,
      ),
      crash,
    );
  });

  it('keeps the reason it was given when Docker does not answer', async () => {
    const docker = {
      listContainers: async () => {
        throw new Error('docker is gone');
      },
    } as unknown as Docker;
    assert.equal(
      await load({ answer: 'serving' })(docker, HUB, crash, before),
      crash,
    );
  });
});
