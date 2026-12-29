import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import fakeImageStore from '../../testing/fakeImageStore';
import loadWithStubs from '../../testing/loadWithStubs';
import pruneStackImages, {
  IMAGE_PRUNE_ENV,
  getImagePruneMode,
  pruneAfterUpdate,
  repositoryKey,
  stackImageIds,
} from './pruneStackImages';

const kit = {
  services: {
    'gluesync-core-hub': { image: 'molo17/gluesync-core-hub:2.3.3.1' },
    // A Compose interpolation, as a customer may write it
    // eslint-disable-next-line no-template-curly-in-string
    'gluesync-mssql-ee': { image: 'molo17/gluesync-mssql-ee:${TAG:-2.3.3.1}' },
    proxy: { image: 'traefik:v3.7.20' },
    prometheus: { image: 'prom/prometheus:v3.5.0' },
    grafana: { image: 'grafana/grafana:12.1.0' },
    portainer: { image: 'portainer/portainer-ce:lts' },
  },
};

const saved = process.env[IMAGE_PRUNE_ENV];
afterEach(() => {
  if (saved === undefined) {
    delete process.env[IMAGE_PRUNE_ENV];
  } else {
    process.env[IMAGE_PRUNE_ENV] = saved;
  }
});

describe('repositoryKey', () => {
  it('names a repository the same whatever the runtime prints', () => {
    assert.equal(repositoryKey('traefik:v3.7.20'), 'docker.io/library/traefik');
    assert.equal(
      repositoryKey('docker.io/library/traefik:v3.7.20'),
      'docker.io/library/traefik',
    );
    assert.equal(
      repositoryKey('docker.io/molo17/gluesync-core-hub:2.3.3.1'),
      'docker.io/molo17/gluesync-core-hub',
    );
    assert.equal(
      repositoryKey('molo17/gluesync-core-hub@sha256:abc'),
      'docker.io/molo17/gluesync-core-hub',
    );
    assert.equal(repositoryKey('ghcr.io/org/app:1.0'), 'ghcr.io/org/app');
    assert.equal(repositoryKey(''), '');
  });
});

describe('pruneStackImages', () => {
  it('removes only older versions of the stack images, never the rest of the host', async () => {
    const engine = fakeImageStore(
      [
        // in use
        { id: 'hub-new', tags: ['molo17/gluesync-core-hub:2.3.3.1'], mb: 500 },
        { id: 'mssql-new', tags: ['molo17/gluesync-mssql-ee:2.3.3.1'] },
        { id: 'traefik-new', tags: ['traefik:v3.7.20'] },
        { id: 'prom-new', tags: ['prom/prometheus:v3.5.0'] },
        { id: 'grafana-new', tags: ['grafana/grafana:12.1.0'] },
        { id: 'portainer-lts', tags: ['portainer/portainer-ce:lts'] },
        // older versions of the stack: removed
        {
          id: 'hub-old',
          tags: ['molo17/gluesync-core-hub:2.3.3.0'],
          mb: 400,
          sharedMb: 300,
        },
        {
          id: 'hub-beta',
          tags: ['molo17/gluesync-core-hub:2.3.3.1.4dbdd8aa7e'],
          mb: 50,
        },
        { id: 'mssql-old', tags: ['molo17/gluesync-mssql-ee:2.3.2.2'], mb: 25 },
        { id: 'traefik-old', tags: ['traefik:v3.6.0'], mb: 10 },
        { id: 'prom-old', tags: ['prom/prometheus:v3.4.1'], mb: 5 },
        { id: 'grafana-old', tags: ['grafana/grafana:11.6.0'], mb: 10 },
        {
          id: 'hub-dangling',
          digests: ['molo17/gluesync-core-hub@sha256:aaa'],
          mb: 0,
        },
        // not the stack's: kept
        { id: 'nginx', tags: ['nginx:1.27'] },
        { id: 'postgres', tags: ['postgres:16'] },
        { id: 'other-molo17', tags: ['molo17/gluesync-oracle-ee:2.3.2.0'] },
        { id: 'foreign-dangling', digests: ['redis@sha256:bbb'] },
        { id: 'anonymous', tags: [] },
        // the stack's, but not older than what runs: kept
        { id: 'hub-newer', tags: ['molo17/gluesync-core-hub:2.3.4.0'] },
        { id: 'portainer-old', tags: ['portainer/portainer-ce:2.21.0'] },
        { id: 'traefik-latest', tags: ['traefik:latest'] },
        // also named outside the stack: kept
        {
          id: 'hub-retagged',
          tags: [
            'molo17/gluesync-core-hub:2.3.2.0',
            'mirror.local/hub:2.3.2.0',
          ],
        },
        // a stopped container uses it: kept
        { id: 'hub-stopped', tags: ['molo17/gluesync-core-hub:2.3.1.4'] },
      ],
      [
        'hub-new',
        'mssql-new',
        'traefik-new',
        'prom-new',
        'grafana-new',
        'portainer-lts',
        'hub-stopped',
        'nginx',
      ],
    );

    const outcome = await pruneStackImages(engine.docker, kit);

    assert.deepEqual(
      engine.remaining().sort(),
      [
        'anonymous',
        'foreign-dangling',
        'grafana-new',
        'hub-new',
        'hub-newer',
        'hub-retagged',
        'hub-stopped',
        'mssql-new',
        'nginx',
        'other-molo17',
        'portainer-lts',
        'portainer-old',
        'postgres',
        'prom-new',
        'traefik-latest',
        'traefik-new',
      ].sort(),
    );
    // 100 (400 - 300 shared) + 50 + 25 + 10 + 5 + 10 + 0
    assert.deepEqual(outcome, {
      pruneResult:
        'Pruned 7 images, and reclaimed 200.00 MB disk space successfully',
    });
    assert.deepEqual(engine.listImagesOptions, [{ 'shared-size': true }]);
    assert.deepEqual(engine.pruneCalls, []);
  });

  it('reads Podman names, docker.io/ included', async () => {
    const engine = fakeImageStore(
      [
        { id: 'new', tags: ['docker.io/molo17/gluesync-core-hub:2.3.3.1'] },
        { id: 'old', tags: ['docker.io/molo17/gluesync-core-hub:2.3.3.0'] },
        { id: 'mine', tags: ['localhost/my-app:1.0'] },
        { id: 'proxy-old', tags: ['docker.io/library/traefik:v3.6.0'] },
        { id: 'proxy', tags: ['docker.io/library/traefik:v3.7.20'] },
      ],
      ['new', 'proxy'],
    );

    await pruneStackImages(engine.docker, {
      services: {
        hub: { image: 'docker.io/molo17/gluesync-core-hub:2.3.3.1' },
        proxy: { image: 'docker.io/traefik:v3.7.20' },
      },
    });

    assert.deepEqual(engine.remaining().sort(), ['mine', 'new', 'proxy']);
  });

  it('orders Windows variants by their version', async () => {
    const engine = fakeImageStore(
      [
        {
          id: 'new',
          tags: ['molo17/gluesync-core-hub:2.3.3.1-win-nanoserver-ltsc2022'],
        },
        {
          id: 'old',
          tags: ['molo17/gluesync-core-hub:2.3.3.0-win-nanoserver-ltsc2022'],
        },
      ],
      ['new'],
    );

    await pruneStackImages(engine.docker, {
      services: {
        hub: {
          image: 'molo17/gluesync-core-hub:2.3.3.1-win-nanoserver-ltsc2022',
        },
      },
    });

    assert.deepEqual(engine.remaining(), ['new']);
  });

  it('keeps every version of a repository no container runs', async () => {
    const engine = fakeImageStore([
      { id: 'a', tags: ['molo17/gluesync-core-hub:2.3.3.0'] },
      { id: 'b', tags: ['molo17/gluesync-core-hub:2.3.3.1'] },
    ]);

    const outcome = await pruneStackImages(engine.docker, kit);

    assert.deepEqual(engine.remaining(), ['a', 'b']);
    assert.deepEqual(outcome, {});
  });

  it('removes nothing when the compose file names no image', async () => {
    const engine = fakeImageStore([{ id: 'a', tags: ['nginx:1'] }]);

    assert.deepEqual(await pruneStackImages(engine.docker, {}), {});
    assert.deepEqual(engine.listImagesOptions, []);
  });

  it('untags every tag of an older image, never by force', async () => {
    const engine = fakeImageStore(
      [
        { id: 'new', tags: ['molo17/gluesync-core-hub:2.3.3.1'] },
        {
          id: 'old',
          tags: [
            'molo17/gluesync-core-hub:2.3.3.0',
            'molo17/gluesync-core-hub:2.3.3',
          ],
        },
      ],
      ['new'],
    );

    await pruneStackImages(engine.docker, kit);

    assert.deepEqual(engine.removals, [
      'molo17/gluesync-core-hub:2.3.3.0',
      'molo17/gluesync-core-hub:2.3.3',
    ]);
    assert.deepEqual(engine.remaining(), ['new']);
  });

  it('keeps an image it cannot remove and goes on with the others', async () => {
    const engine = fakeImageStore(
      [
        { id: 'new', tags: ['molo17/gluesync-core-hub:2.3.3.1'] },
        { id: 'old', tags: ['molo17/gluesync-core-hub:2.3.3.0'], mb: 1 },
        { id: 'older', tags: ['molo17/gluesync-core-hub:2.3.2.0'], mb: 2 },
      ],
      ['new'],
      ['molo17/gluesync-core-hub:2.3.3.0'],
    );

    const outcome = await pruneStackImages(engine.docker, kit);

    assert.deepEqual(engine.remaining().sort(), ['new', 'old']);
    assert.deepEqual(outcome, {
      pruneResult:
        'Pruned 1 images, and reclaimed 2.00 MB disk space successfully',
    });
  });

  it('reports an error when no older image could be removed', async () => {
    const engine = fakeImageStore(
      [
        { id: 'new', tags: ['molo17/gluesync-core-hub:2.3.3.1'] },
        { id: 'old', tags: ['molo17/gluesync-core-hub:2.3.3.0'] },
      ],
      ['new'],
      ['molo17/gluesync-core-hub:2.3.3.0'],
    );

    assert.deepEqual(await pruneStackImages(engine.docker, kit), {
      pruneError:
        'Could not remove 1 older images of the stack: see the Conductor log',
    });
  });

  it('reports a failed listing, never throws', async () => {
    const engine = fakeImageStore([]);
    const outcome = await pruneStackImages(
      {
        ...engine.docker,
        listContainers: async () => {
          throw new Error('engine gone');
        },
      } as unknown as typeof engine.docker,
      kit,
    );

    assert.deepEqual(outcome, { pruneError: 'engine gone' });
  });

  it('removes a nameless image the stack ran before the update (containerd image store)', async () => {
    const engine = fakeImageStore(
      [
        { id: 'hub-new', tags: ['molo17/gluesync-core-hub:develop'] },
        // develop pulled again: on the containerd store the old one keeps no name
        { id: 'hub-old', mb: 7 },
        // nameless too, but nothing of the stack ran it
        { id: 'stranger' },
      ],
      ['hub-new'],
    );

    const outcome = await pruneStackImages(
      engine.docker,
      kit,
      new Set(['hub-old']),
    );

    assert.deepEqual(engine.remaining().sort(), ['hub-new', 'stranger']);
    assert.deepEqual(engine.removals, ['hub-old']);
    assert.deepEqual(outcome, {
      pruneResult:
        'Pruned 1 images, and reclaimed 7.00 MB disk space successfully',
    });
  });

  it('removes an image the stack ran before whose tag cannot be ordered (latest, develop)', async () => {
    const engine = fakeImageStore(
      [
        { id: 'hub-new', tags: ['molo17/gluesync-core-hub:2.3.3.1'] },
        // The kit's compose file named :latest before the first update
        { id: 'hub-old', tags: ['molo17/gluesync-core-hub:latest'] },
        { id: 'chronos-old', tags: ['molo17/gluesync-chronos:develop'] },
        // Nothing of the stack ran it: an unordered tag is kept
        { id: 'hub-lts', tags: ['molo17/gluesync-core-hub:lts'] },
      ],
      ['hub-new'],
    );

    await pruneStackImages(
      engine.docker,
      {
        services: {
          ...kit.services,
          chronos: { image: 'molo17/gluesync-chronos:0.2.1' },
        },
      },
      new Set(['hub-old', 'chronos-old']),
    );

    assert.deepEqual(engine.remaining().sort(), ['hub-lts', 'hub-new']);
  });

  it('keeps an image the stack ran before when it carries another name now', async () => {
    const engine = fakeImageStore(
      [
        { id: 'hub-new', tags: ['molo17/gluesync-core-hub:2.3.3.1'] },
        { id: 'hub-old', tags: ['someone/else:1.0'] },
        { id: 'hub-older', digests: ['someone/else@sha256:ccc'] },
      ],
      ['hub-new'],
    );

    await pruneStackImages(
      engine.docker,
      kit,
      new Set(['hub-old', 'hub-older']),
    );

    assert.deepEqual(engine.remaining().sort(), [
      'hub-new',
      'hub-old',
      'hub-older',
    ]);
  });
});

describe('stackImageIds', () => {
  const service = (name: string, project = 'gluesync') => ({
    'com.docker.compose.service': name,
    'com.docker.compose.project': project,
  });
  const containers = [
    { ImageID: 'hub', Labels: service('gluesync-core-hub') },
    { ImageID: 'proxy', Labels: service('proxy') },
    { ImageID: 'web', Labels: service('web') },
    // Another project's service with a name the kit uses too
    { ImageID: 'their-grafana', Labels: service('grafana', 'shop') },
    { ImageID: 'plain' },
  ];
  const listing = (seen: unknown[] = []) =>
    ({
      listContainers: async (opts: unknown) => {
        seen.push(opts);
        return containers;
      },
    }) as unknown as Parameters<typeof stackImageIds>[0];

  it('lists the images the compose services of its own project run', async () => {
    const seen: unknown[] = [];

    assert.deepEqual(
      [...(await stackImageIds(listing(seen), kit, 'gluesync'))].sort(),
      ['hub', 'proxy'],
    );
    assert.deepEqual(seen, [{ all: true }]);
  });

  it('is empty, without asking Docker, when its own project is unknown', async () => {
    const seen: unknown[] = [];

    assert.deepEqual(
      [...(await stackImageIds(listing(seen), kit, undefined))],
      [],
    );
    assert.deepEqual(seen, []);
  });

  it('is empty when Docker does not answer', async () => {
    const docker = {
      listContainers: async () => {
        throw new Error('engine gone');
      },
    } as unknown as Parameters<typeof stackImageIds>[0];

    assert.deepEqual([...(await stackImageIds(docker, kit, 'gluesync'))], []);
  });
});

describe('pruneAfterUpdate', () => {
  const engineWithOld = () =>
    fakeImageStore(
      [
        { id: 'new', tags: ['molo17/gluesync-core-hub:2.3.3.1'] },
        { id: 'old', tags: ['molo17/gluesync-core-hub:2.3.3.0'] },
        { id: 'nginx', tags: ['nginx:1.27'] },
      ],
      ['new'],
    );

  it('prunes the stack only by default, never the whole host (16 Dec 2026)', async () => {
    delete process.env[IMAGE_PRUNE_ENV];
    const engine = engineWithOld();

    await pruneAfterUpdate(engine.docker, kit);

    assert.deepEqual(engine.pruneCalls, []);
    assert.deepEqual(engine.remaining().sort(), ['new', 'nginx']);
  });

  it('UPDATE_IMAGE_PRUNE=off removes nothing', async () => {
    process.env[IMAGE_PRUNE_ENV] = 'off';
    const engine = engineWithOld();

    assert.deepEqual(await pruneAfterUpdate(engine.docker, kit), {});
    assert.deepEqual(engine.pruneCalls, []);
    assert.deepEqual(engine.removals, []);
  });

  it('UPDATE_IMAGE_PRUNE=all prunes every unused image, as before', async () => {
    process.env[IMAGE_PRUNE_ENV] = ' ALL ';
    const engine = engineWithOld();
    const docker = {
      ...engine.docker,
      pruneImages: async (opts: unknown) => {
        engine.pruneCalls.push(opts);
        return {
          ImagesDeleted: [{ Deleted: 'old' }, { Deleted: 'nginx' }],
          SpaceReclaimed: 3 * 1024 * 1024,
        };
      },
    };

    const outcome = await pruneAfterUpdate(
      docker as unknown as typeof engine.docker,
      kit,
    );

    assert.deepEqual(engine.pruneCalls, [
      { force: true, filters: { dangling: { false: true } } },
    ]);
    assert.deepEqual(outcome, {
      pruneResult:
        'Pruned 2 images, and reclaimed 3.00 MB disk space successfully',
    });
  });

  it('UPDATE_IMAGE_PRUNE=all reports a failed prune', async () => {
    process.env[IMAGE_PRUNE_ENV] = 'all';
    const engine = engineWithOld();
    const docker = {
      ...engine.docker,
      pruneImages: async () => {
        throw new Error('prune denied');
      },
    };

    assert.deepEqual(
      await pruneAfterUpdate(docker as unknown as typeof engine.docker, kit),
      { pruneError: 'prune denied' },
    );
  });

  it('reads an unknown value as stack', () => {
    process.env[IMAGE_PRUNE_ENV] = 'everything';
    assert.equal(getImagePruneMode(), 'stack');
    process.env[IMAGE_PRUNE_ENV] = '';
    assert.equal(getImagePruneMode(), 'stack');
    process.env[IMAGE_PRUNE_ENV] = 'Off';
    assert.equal(getImagePruneMode(), 'off');
  });
});

describe('image-prune log lines', () => {
  // The helper with its logger recorded
  const withLogs = () => {
    const lines: string[] = [];
    const log =
      (level: string) =>
      (...args: unknown[]) => {
        lines.push(
          `${level}: ${args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`,
        );
      };
    const logger = {
      debug: log('debug'),
      info: log('info'),
      warn: log('warn'),
      error: log('error'),
    };
    const subject = loadWithStubs<typeof import('./pruneStackImages')>(
      path.resolve(__dirname, './pruneStackImages'),
      {
        [path.resolve(__dirname, '../../utils/logger')]: {
          getLogger: () => logger,
        },
      },
    );

    return { subject, lines };
  };

  it('logs no prune line when no image was a candidate', async () => {
    const { subject, lines } = withLogs();
    const host = fakeImageStore(
      [
        { id: 'grafana-1', tags: ['grafana:1.0'] },
        { id: 'nginx', tags: ['nginx:1.27'] },
      ],
      ['grafana-1'],
    );

    await subject.default(host.docker, {
      services: { grafana: { image: 'grafana:1.0' } },
    });

    assert.equal(
      lines.some(line => line.includes('older stack images')),
      false,
    );
  });

  it('logs the prune line when there were candidates', async () => {
    const { subject, lines } = withLogs();
    const host = fakeImageStore(
      [
        { id: 'grafana-1', tags: ['grafana:1.0'] },
        { id: 'grafana-0', tags: ['grafana:0.9'] },
      ],
      ['grafana-1'],
    );

    await subject.default(host.docker, {
      services: { grafana: { image: 'grafana:1.0' } },
    });

    assert.ok(
      lines.some(
        line =>
          line.startsWith('info:') &&
          line.includes('[image-prune] removed 1 older stack images'),
      ),
    );
  });

  it('warns once about an unknown UPDATE_IMAGE_PRUNE value', () => {
    const { subject, lines } = withLogs();
    process.env[IMAGE_PRUNE_ENV] = 'everything';

    assert.equal(subject.getImagePruneMode(), 'stack');
    assert.deepEqual(lines.filter(line => line.startsWith('warn:')).length, 1);
    assert.ok(
      lines[0]?.includes(
        'UPDATE_IMAGE_PRUNE=everything is not stack, all or off',
      ),
    );
  });
});
