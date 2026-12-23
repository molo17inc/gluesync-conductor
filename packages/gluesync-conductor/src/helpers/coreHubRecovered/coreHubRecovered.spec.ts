import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import type Docker from 'dockerode';

import loadWithStubs from '../../testing/loadWithStubs';
import type { CoreHubAnswer } from '../coreHubAnswer/coreHubAnswer.model';
import type * as Subject from './coreHubRecovered';

const here = (p: string): string => path.resolve(__dirname, p);
const HUB = 'gluesync-core-hub';
const log = { logs: async () => '' };

const load = (
  setup: Readonly<{
    // The answer, by address
    answers?: Readonly<Record<string, CoreHubAnswer>>;
    off?: boolean;
    databaseOpen?: boolean;
  }> = {},
) =>
  loadWithStubs<typeof Subject>(here('./coreHubRecovered'), {
    [here('../coreHubAnswer/coreHubAnswer')]: {
      default: async (id: string) =>
        setup.off || id !== HUB
          ? undefined
          : async (addresses: ReadonlyArray<string>) =>
              setup.answers?.[addresses[0]] ?? 'silent',
      containerAddresses: (inspect: { Id: string }) => [inspect.Id],
      hadOpenedDatabase: async () => setup.databaseOpen ?? false,
    },
    [here('../../utils/logger')]: {
      getLogger: () => ({ warn: () => undefined }),
    },
  });

type Fake = Readonly<{
  id: string;
  created: number;
  running?: boolean;
  image?: string;
}>;

const dockerWith = (...containers: ReadonlyArray<Fake>): Docker =>
  ({
    listContainers: async () =>
      containers.map(c => ({ Id: c.id, Created: c.created })),
    getContainer: (id: string) => ({
      id,
      inspect: async () => {
        const found = containers.find(c => c.id === id);
        return {
          Id: id,
          State: { Running: found?.running ?? true },
          Config: { Image: found?.image ?? 'hub:2' },
        };
      },
    }),
  }) as unknown as Docker;

describe('hasCoreHubRecovered', () => {
  it('knows a Core Hub that answers by now', async () => {
    const { hasCoreHubRecovered } = load({ answers: { new: 'serving' } });
    assert.equal(
      await hasCoreHubRecovered(HUB, async () => ({ addresses: ['new'] })),
      true,
    );
  });

  it('knows one whose log says that its database was open', async () => {
    const { hasCoreHubRecovered } = load({ databaseOpen: true });
    assert.equal(
      await hasCoreHubRecovered(HUB, async () => ({ addresses: [], log })),
      true,
    );
  });

  it('leaves the others to the rollback', async () => {
    const { hasCoreHubRecovered } = load();
    assert.equal(
      await hasCoreHubRecovered(HUB, async () => ({ addresses: ['x'], log })),
      false,
    );
    assert.equal(await hasCoreHubRecovered(HUB, async () => undefined), false);
    assert.equal(
      await hasCoreHubRecovered(HUB, () =>
        Promise.reject(new Error('docker is gone')),
      ),
      false,
    );
  });

  it('looks at nothing for another service, or when it is turned off', async () => {
    const untouched = () => assert.fail('nothing to look at');
    assert.equal(await load().hasCoreHubRecovered('grafana', untouched), false);
    assert.equal(
      await load({ off: true }).hasCoreHubRecovered(HUB, untouched),
      false,
    );
  });
});

describe('findNewContainer', () => {
  const { findNewContainer } = load();
  const before = { [HUB]: 'old@sha256:1' };

  it('finds the container the update created', async () => {
    const found = await findNewContainer(
      dockerWith({ id: 'new', created: 2 }),
      HUB,
      'hub:1',
      before,
    );
    assert.deepEqual(found?.addresses, ['new']);
  });

  it('finds none after a pull that failed: the previous version still runs', async () => {
    const docker = dockerWith({ id: 'old', created: 1, image: 'hub:1' });
    assert.equal(
      await findNewContainer(docker, HUB, 'hub:1', before),
      undefined,
    );
    assert.equal(await findNewContainer(docker, HUB, 'hub:1'), undefined);
  });

  // `up` created the new container and could not stop the old one
  it('does not take the previous container, still running, for the new one', async () => {
    const docker = dockerWith(
      { id: 'old', created: 1, image: 'hub:1' },
      { id: 'new', created: 2, running: false },
    );
    assert.deepEqual(
      (await findNewContainer(docker, HUB, 'hub:1', before))?.addresses,
      [],
    );
  });

  it('goes by the image when the containers were not read before the update', async () => {
    const docker = dockerWith({ id: 'new', created: 2 });
    assert.deepEqual(
      (await findNewContainer(docker, HUB, 'hub:1'))?.addresses,
      ['new'],
    );
    // Cannot be compared
    // eslint-disable-next-line no-template-curly-in-string -- as in a compose file
    const interpolated = '${REGISTRY}/hub:1';
    assert.equal(await findNewContainer(docker, HUB, interpolated), undefined);
  });
});
