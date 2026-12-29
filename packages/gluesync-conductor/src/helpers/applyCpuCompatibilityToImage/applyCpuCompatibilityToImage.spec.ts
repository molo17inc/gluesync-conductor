import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import loadWithStubs from '../../testing/loadWithStubs';
import { RawComposeService } from '../../models/composeFile.model';
import { getLogger } from '../../utils/logger';

type Subject = typeof import('./applyCpuCompatibilityToImage');

type Services = Readonly<Record<string, RawComposeService>>;

const CORE_HUB = 'molo17/gluesync-core-hub';
const CHRONOS = 'molo17/gluesync-chronos';

const load = ({
  cpuSupportsV3,
  existing = [],
  unreachable = false,
  running = [],
}: Readonly<{
  cpuSupportsV3: boolean;
  existing?: ReadonlyArray<string>;
  // the lookup cannot tell (registry down, credentials refused)
  unreachable?: boolean;
  // images of running containers on this host
  running?: ReadonlyArray<string>;
}>) => {
  const asked: string[] = [];
  const detections: number[] = [];

  const subject = loadWithStubs<Subject>(
    path.resolve(__dirname, './applyCpuCompatibilityToImage'),
    {
      [path.resolve(
        __dirname,
        '../detectCpuSupportsX86_64V3/detectCpuSupportsX86_64V3',
      )]: {
        default: () => {
          detections.push(1);
          return cpuSupportsV3;
        },
      },
      [path.resolve(__dirname, '../dockerImageLookup/dockerImageLookup')]: {
        default: async () => 'unknown',
      },
      [path.resolve(__dirname, '../imageRunsHere/imageRunsHere')]: {
        default: async (image: string) => running.includes(image),
      },
    },
  );

  const imageExists = async (image: string) => {
    asked.push(image);
    if (existing.includes(image)) {
      return 'found' as const;
    }
    return unreachable ? ('unknown' as const) : ('missing' as const);
  };

  return { ...subject, imageExists, asked, detections };
};

const servicesOf = (...images: ReadonlyArray<string>): Services =>
  Object.fromEntries(
    images.map((image, i) => [`svc${i}`, { image } as RawComposeService]),
  );

const imagesOf = (services: Services): ReadonlyArray<string> =>
  Object.values(services).map(s => s.image);

describe('applyCpuCompatibilityToImage', () => {
  describe('on an old CPU (no x86-64-v3)', () => {
    it('adds -debian to Core Hub when that image exists', async () => {
      const {
        default: apply,
        imageExists,
        asked,
      } = load({
        cpuSupportsV3: false,
        existing: [`${CORE_HUB}:2.3.1-debian`],
      });
      const services = servicesOf(`${CORE_HUB}:2.3.1`);

      const result = await apply(services, ['svc0'], false, imageExists);

      assert.deepEqual(imagesOf(result.services), [`${CORE_HUB}:2.3.1-debian`]);
      assert.deepEqual(result.updatedIds, ['svc0']);
      assert.deepEqual(asked, [`${CORE_HUB}:2.3.1-debian`]);
    });

    it('keeps Core Hub plain when its -debian image does not exist, and reports no update', async () => {
      // A registry without the variant (a mirror, the sandbox registry, a
      // build never published as -debian): moving to it leaves every later
      // recreate on `manifest unknown`
      const image = 'localhost:5000/molo17/gluesync-core-hub:2.3.0.100';
      const {
        default: apply,
        imageExists,
        asked,
      } = load({
        cpuSupportsV3: false,
      });
      const services = servicesOf(image);

      const result = await apply(services, ['svc0'], false, imageExists);

      assert.equal(result.services, services);
      assert.deepEqual(result.updatedIds, []);
      assert.deepEqual(asked, [`${image}-debian`]);
    });

    it('moves Core Hub to -debian, as before, when nobody can tell whether it exists', async () => {
      // Registry down or refusing the daemon's credentials: the plain image
      // may not run on this CPU, so Core Hub moves as it always did
      const {
        default: apply,
        imageExists,
        asked,
      } = load({
        cpuSupportsV3: false,
        unreachable: true,
      });

      const result = await apply(
        servicesOf(`${CORE_HUB}:2.3.1`, `${CHRONOS}:0.3.2`),
        ['svc0', 'svc1'],
        false,
        imageExists,
      );

      assert.deepEqual(imagesOf(result.services), [
        `${CORE_HUB}:2.3.1-debian`,
        `${CHRONOS}:0.3.2`,
      ]);
      assert.deepEqual(result.updatedIds, ['svc0']);
      assert.deepEqual(asked, [
        `${CORE_HUB}:2.3.1-debian`,
        `${CHRONOS}:0.3.2-debian`,
      ]);
    });

    it('keeps a plain Core Hub that already runs here when nobody can tell whether -debian exists', async () => {
      // An earlier start found no -debian and kept it plain: a start while
      // the registry is down must not move it to that missing tag
      const {
        default: apply,
        imageExists,
        asked,
      } = load({
        cpuSupportsV3: false,
        unreachable: true,
        running: [`${CORE_HUB}:2.3.1`],
      });
      const services = servicesOf(`${CORE_HUB}:2.3.1`);

      const result = await apply(services, ['svc0'], false, imageExists);

      assert.equal(result.services, services);
      assert.deepEqual(result.updatedIds, []);
      assert.deepEqual(asked, [`${CORE_HUB}:2.3.1-debian`]);
    });

    it('leaves a Core Hub that already is -debian alone, without asking', async () => {
      const {
        default: apply,
        imageExists,
        asked,
      } = load({
        cpuSupportsV3: false,
      });
      const services = servicesOf(`${CORE_HUB}:2.3.1-debian`);

      const result = await apply(services, ['svc0'], false, imageExists);

      assert.equal(result.services, services);
      assert.deepEqual(asked, []);
    });

    it('leaves a digest-pinned or interpolated Core Hub tag to the customer', async () => {
      const {
        default: apply,
        imageExists,
        asked,
      } = load({
        cpuSupportsV3: false,
        existing: ['anything'],
      });
      // eslint-disable-next-line no-template-curly-in-string -- Compose interpolation is the subject
      const interpolated = `${CORE_HUB}:\${TAG:-2.3.1}`;
      const services = servicesOf(`${CORE_HUB}:2.3.1@sha256:abc`, interpolated);

      const result = await apply(
        services,
        ['svc0', 'svc1'],
        false,
        imageExists,
      );

      assert.equal(result.services, services);
      assert.deepEqual(asked, []);
    });

    it('adds -debian to Chronos when that image exists', async () => {
      const {
        default: apply,
        imageExists,
        asked,
      } = load({
        cpuSupportsV3: false,
        existing: [`${CHRONOS}:0.3.2-debian`],
      });

      const result = await apply(
        servicesOf(`${CHRONOS}:0.3.2`),
        ['svc0'],
        false,
        imageExists,
      );

      assert.deepEqual(imagesOf(result.services), [`${CHRONOS}:0.3.2-debian`]);
      assert.deepEqual(result.updatedIds, ['svc0']);
      assert.deepEqual(asked, [`${CHRONOS}:0.3.2-debian`]);
    });

    it('keeps Chronos 0.3.1, which has no -debian image, and reports no update', async () => {
      const { default: apply, imageExists } = load({ cpuSupportsV3: false });
      const services = servicesOf(`${CHRONOS}:0.3.1`);

      const result = await apply(services, ['svc0'], false, imageExists);

      assert.equal(result.services, services);
      assert.deepEqual(result.updatedIds, []);
    });

    it('leaves a Chronos that already is -debian alone, without asking', async () => {
      const {
        default: apply,
        imageExists,
        asked,
      } = load({
        cpuSupportsV3: false,
      });
      const services = servicesOf(`${CHRONOS}:0.3.2-debian`);

      const result = await apply(services, ['svc0'], false, imageExists);

      assert.equal(result.services, services);
      assert.deepEqual(result.updatedIds, []);
      assert.deepEqual(asked, []);
    });

    it('treats an untagged Chronos as latest', async () => {
      const {
        default: apply,
        imageExists,
        asked,
      } = load({
        cpuSupportsV3: false,
        existing: [`${CHRONOS}:latest-debian`],
      });

      const result = await apply(
        servicesOf(CHRONOS),
        ['svc0'],
        false,
        imageExists,
      );

      assert.deepEqual(asked, [`${CHRONOS}:latest-debian`]);
      assert.deepEqual(imagesOf(result.services), [`${CHRONOS}:latest-debian`]);
    });

    it('leaves a digest-pinned or interpolated Chronos tag to the customer', async () => {
      const {
        default: apply,
        imageExists,
        asked,
      } = load({
        cpuSupportsV3: false,
        existing: ['anything'],
      });
      // eslint-disable-next-line no-template-curly-in-string -- Compose interpolation is the subject
      const interpolated = `${CHRONOS}:\${TAG:-0.3.2}`;
      const services = servicesOf(`${CHRONOS}:0.3.2@sha256:abc`, interpolated);

      const result = await apply(
        services,
        ['svc0', 'svc1'],
        false,
        imageExists,
      );

      assert.equal(result.services, services);
      assert.deepEqual(asked, []);
    });

    it('does not touch other services', async () => {
      const {
        default: apply,
        imageExists,
        asked,
      } = load({
        cpuSupportsV3: false,
      });
      const services = servicesOf(
        'molo17/grafana:11',
        'molo17/gluesync-mssql-cdc:2.3.1',
      );

      const result = await apply(
        services,
        ['svc0', 'svc1'],
        false,
        imageExists,
      );

      assert.equal(result.services, services);
      assert.deepEqual(asked, []);
    });
  });

  describe('on a CPU with x86-64-v3', () => {
    it('strips -debian from Core Hub and from Chronos', async () => {
      const {
        default: apply,
        imageExists,
        asked,
      } = load({
        cpuSupportsV3: true,
      });

      const result = await apply(
        servicesOf(`${CORE_HUB}:2.3.1-debian`, `${CHRONOS}:0.3.2-debian`),
        ['svc0', 'svc1'],
        false,
        imageExists,
      );

      assert.deepEqual(imagesOf(result.services), [
        `${CORE_HUB}:2.3.1`,
        `${CHRONOS}:0.3.2`,
      ]);
      assert.deepEqual(result.updatedIds, ['svc0', 'svc1']);
      assert.deepEqual(asked, []);
    });

    it('leaves plain images alone', async () => {
      const { default: apply, imageExists } = load({ cpuSupportsV3: true });
      const services = servicesOf(`${CORE_HUB}:2.3.1`, `${CHRONOS}:0.3.2`);

      const result = await apply(
        services,
        ['svc0', 'svc1'],
        false,
        imageExists,
      );

      assert.equal(result.services, services);
      assert.deepEqual(result.updatedIds, []);
    });
  });

  it('touches nothing on Windows, not even the CPU detection', async () => {
    const {
      default: apply,
      imageExists,
      asked,
      detections,
    } = load({
      cpuSupportsV3: false,
      existing: [`${CHRONOS}:0.3.2-debian`],
    });
    const services = servicesOf(`${CORE_HUB}:2.3.1`, `${CHRONOS}:0.3.2`);

    const result = await apply(services, ['svc0', 'svc1'], true, imageExists);

    assert.equal(result.services, services);
    assert.deepEqual(result.updatedIds, []);
    assert.deepEqual(asked, []);
    assert.deepEqual(detections, []);
  });
});

describe('cpuCompatibleUpdateImage', () => {
  it('moves a plain Chronos to <new>-debian on an old CPU when it exists', async () => {
    const { cpuCompatibleUpdateImage, imageExists } = load({
      cpuSupportsV3: false,
      existing: [`${CHRONOS}:0.3.2-debian`],
    });

    assert.equal(
      await cpuCompatibleUpdateImage(`${CHRONOS}:0.3.2`, false, imageExists),
      `${CHRONOS}:0.3.2-debian`,
    );
  });

  it('keeps it plain when the new version has no -debian image', async () => {
    const { cpuCompatibleUpdateImage, imageExists } = load({
      cpuSupportsV3: false,
    });

    assert.equal(
      await cpuCompatibleUpdateImage(`${CHRONOS}:0.3.2`, false, imageExists),
      `${CHRONOS}:0.3.2`,
    );
  });

  it('never strips an existing -debian, nor asks, nor detects the CPU', async () => {
    const { cpuCompatibleUpdateImage, imageExists, asked, detections } = load({
      cpuSupportsV3: true,
    });

    assert.equal(
      await cpuCompatibleUpdateImage(
        `${CHRONOS}:0.3.3-debian`,
        false,
        imageExists,
      ),
      `${CHRONOS}:0.3.3-debian`,
    );
    assert.deepEqual(asked, []);
    assert.deepEqual(detections, []);
  });

  it('leaves a plain Chronos on a v3 CPU, Windows, and other services alone', async () => {
    const v3 = load({ cpuSupportsV3: true });
    const old = load({
      cpuSupportsV3: false,
      existing: [`${CHRONOS}:0.3.2-debian`, `${CORE_HUB}:2.3.1-debian`],
    });

    assert.equal(
      await v3.cpuCompatibleUpdateImage(
        `${CHRONOS}:0.3.2`,
        false,
        v3.imageExists,
      ),
      `${CHRONOS}:0.3.2`,
    );
    assert.equal(
      await old.cpuCompatibleUpdateImage(
        `${CHRONOS}:0.3.2`,
        true,
        old.imageExists,
      ),
      `${CHRONOS}:0.3.2`,
    );
    assert.equal(
      await old.cpuCompatibleUpdateImage(
        'molo17/gluesync-mssql-cdc:2.3.1',
        false,
        old.imageExists,
      ),
      'molo17/gluesync-mssql-cdc:2.3.1',
    );
  });

  it('keeps a plain Core Hub or Chronos when nobody can tell whether <new>-debian exists', async () => {
    // At update time the plain tag is one adoption chose (or a v3 CPU wrote):
    // a registry blip must not move it to a tag that likely is not there
    const old = load({ cpuSupportsV3: false, unreachable: true });

    assert.equal(
      await old.cpuCompatibleUpdateImage(
        `${CORE_HUB}:2.3.2`,
        false,
        old.imageExists,
      ),
      `${CORE_HUB}:2.3.2`,
    );
    assert.equal(
      await old.cpuCompatibleUpdateImage(
        `${CHRONOS}:0.3.3`,
        false,
        old.imageExists,
      ),
      `${CHRONOS}:0.3.3`,
    );
    assert.deepEqual(old.asked, [
      `${CORE_HUB}:2.3.2-debian`,
      `${CHRONOS}:0.3.3-debian`,
    ]);
  });

  it('moves a plain Core Hub to <new>-debian on an old CPU when it exists, not when it is missing', async () => {
    // A Core Hub kept plain because its old tag had no -debian (a mirror):
    // the new version may have it
    const old = load({
      cpuSupportsV3: false,
      existing: [`${CORE_HUB}:2.3.2-debian`],
    });

    assert.equal(
      await old.cpuCompatibleUpdateImage(
        `${CORE_HUB}:2.3.2`,
        false,
        old.imageExists,
      ),
      `${CORE_HUB}:2.3.2-debian`,
    );
    assert.equal(
      await old.cpuCompatibleUpdateImage(
        `${CORE_HUB}:2.3.3`,
        false,
        old.imageExists,
      ),
      `${CORE_HUB}:2.3.3`,
    );
  });
});

describe('lookupOncePerImage', () => {
  it('asks once per image, however many times and however concurrently', async () => {
    const { lookupOncePerImage } = load({ cpuSupportsV3: false });
    const asked: string[] = [];
    const lookup = lookupOncePerImage(async image => {
      asked.push(image);
      return 'missing';
    });

    const answers = await Promise.all([
      lookup(`${CORE_HUB}:2.3.1-debian`),
      lookup(`${CORE_HUB}:2.3.1-debian`),
      lookup(`${CHRONOS}:0.3.2-debian`),
    ]);
    await lookup(`${CORE_HUB}:2.3.1-debian`);

    assert.deepEqual(answers, ['missing', 'missing', 'missing']);
    assert.deepEqual(asked, [
      `${CORE_HUB}:2.3.1-debian`,
      `${CHRONOS}:0.3.2-debian`,
    ]);
  });
});

describe('one adoption run', () => {
  it('logs the outcome of each -debian lookup once, however often the rules run', async () => {
    const {
      default: apply,
      lookupOncePerImage,
      imageExists,
      asked,
    } = load({ cpuSupportsV3: false });
    const services = servicesOf(`${CORE_HUB}:2.3.1`);
    const warnings: string[] = [];
    const logger = getLogger();
    const warn = logger.warn.bind(logger);
    // eslint-disable-next-line functional/immutable-data -- capture the warnings of this test
    logger.warn = ((message: string) => {
      warnings.push(message);
    }) as typeof logger.warn;

    try {
      const lookup = lookupOncePerImage(imageExists);
      await apply(services, ['svc0'], false, lookup);
      await apply(services, ['svc0'], false, lookup);
    } finally {
      // eslint-disable-next-line functional/immutable-data -- restore the logger
      logger.warn = warn;
    }

    assert.deepEqual(asked, [`${CORE_HUB}:2.3.1-debian`]);
    assert.equal(
      warnings.filter(w => w.includes('-debian does not exist')).length,
      1,
    );
  });
});
