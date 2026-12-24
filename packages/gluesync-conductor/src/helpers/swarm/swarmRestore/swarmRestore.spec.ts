import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import fakeSwarmDocker, {
  buildService,
  buildTask,
} from '../../../testing/fakeSwarmDocker';
import loadWithStubs from '../../../testing/loadWithStubs';
import type { NewCoreHub } from '../../coreHubRecovered/coreHubRecovered.model';
import type { SwarmRestore } from './swarmRestore.model';

const here = (p: string): string => path.resolve(__dirname, p);

describe('swarmRestore: a Core Hub that came up before its rollback', () => {
  // What the check is given to ask, for a service on `image` with these tasks
  const found = async (
    image: string,
    taskImages: ReadonlyArray<string>,
    drops = 0,
  ) => {
    const seen: Array<NewCoreHub | undefined> = [];
    const swarmRestore = loadWithStubs<{ default: SwarmRestore }>(
      here('./swarmRestore'),
      {
        [here('../../coreHubRecovered/coreHubRecovered')]: {
          hasCoreHubRecovered: async (
            _id: string,
            findNew: () => Promise<NewCoreHub | undefined>,
          ) => {
            seen.push(await findNew());
            return true;
          },
        },
      },
    ).default;
    const looks = new Map([['n', 0]]);
    const { docker } = fakeSwarmDocker({
      services: () => {
        looks.set('n', (looks.get('n') ?? 0) + 1);
        if ((looks.get('n') ?? 0) <= drops) {
          throw Object.assign(new Error('connect ECONNREFUSED'), {
            code: 'ECONNREFUSED',
          });
        }
        return [buildService('core-hub', { image })];
      },
      tasks: taskImages.map((taskImage, n) =>
        buildTask('core-hub', { taskId: `task-${n}`, image: taskImage }),
      ),
    });
    await swarmRestore('gs').hasRecovered(docker, 'core-hub', 'hub:1');
    return seen[0];
  };

  it('is asked by its service name', async () => {
    assert.deepEqual(await found('hub:2', ['hub:2']), {
      addresses: ['core-hub'],
    });
  });

  it('is looked for again when Docker drops during the look', async () => {
    assert.deepEqual(await found('hub:2', ['hub:2'], 1), {
      addresses: ['core-hub'],
    });
  });

  it('is not there once Swarm has put the previous version back', async () => {
    assert.equal(await found('hub:1', ['hub:1']), undefined);
  });

  it('is not asked while a task of the previous version may answer', async () => {
    assert.deepEqual(await found('hub:2', ['hub:1']), { addresses: [] });
    assert.deepEqual(await found('hub:2', []), { addresses: [] });
  });
});
