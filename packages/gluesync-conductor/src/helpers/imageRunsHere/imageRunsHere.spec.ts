import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import imageRunsHere from './imageRunsHere';

const dockerListing = (listContainers: () => Promise<unknown>) =>
  ({ listContainers }) as never;

const running = (...images: ReadonlyArray<string>) =>
  dockerListing(async () => images.map(Image => ({ Image })));

describe('imageRunsHere', () => {
  it('is true when a running container has that image', async () => {
    assert.equal(
      await imageRunsHere('molo17/gluesync-core-hub:2.3.1', {
        docker: running(
          'molo17/gluesync-chronos:0.3.2',
          'molo17/gluesync-core-hub:2.3.1',
        ),
      }),
      true,
    );
  });

  it('compares Docker and Podman spellings of the name', async () => {
    assert.equal(
      await imageRunsHere('molo17/gluesync-core-hub:2.3.1', {
        docker: running('docker.io/molo17/gluesync-core-hub:2.3.1'),
      }),
      true,
    );
  });

  it('is false for another tag or variant', async () => {
    assert.equal(
      await imageRunsHere('molo17/gluesync-core-hub:2.3.1', {
        docker: running(
          'molo17/gluesync-core-hub:2.3.0',
          'molo17/gluesync-core-hub:2.3.1-debian',
        ),
      }),
      false,
    );
  });

  it('is false when Docker fails or does not answer in time', async () => {
    assert.equal(
      await imageRunsHere('molo17/gluesync-core-hub:2.3.1', {
        docker: dockerListing(async () => {
          throw new Error('connect ECONNREFUSED');
        }),
      }),
      false,
    );
    assert.equal(
      await imageRunsHere('molo17/gluesync-core-hub:2.3.1', {
        docker: dockerListing(
          () =>
            new Promise(() => {
              // never settles
            }),
        ),
        timeoutMs: 20,
      }),
      false,
    );
  });
});
