import assert from 'node:assert/strict';
import fsp, {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';

import KIT_CERTIFICATE_PEM from '../../testing/kitCertificateFixture';
import { generateProxyCertificate } from '../proxyCertificateMaterial/proxyCertificateMaterial';
import { ProxyCertificateRefusal } from './proxyCertificate.errors';
import {
  bindMounts,
  certificateFilesOf,
  conductorPathOf,
  finishInterruptedReplacement,
  repairInterruptedFiles,
  planSiteProxyCertificate,
  hostPathOf,
  inspectProxyCertificate,
  locateProxyCertificate,
  replaceProxyCertificate,
} from './proxyCertificate';

const ROOT = '/opt/gluesync-conductor/root-folder';
const KIT_KEY = 'the key of the kit\n';

const TRAEFIK_YML = `providers:
  file:
    filename: "/etc/traefik/certs.yml"
    watch: true
`;

const CERTS_YML = `tls:
  stores:
    default:
      defaultCertificate:
        certFile: /etc/traefik/gluesync-cert.pem
        keyFile: /etc/traefik/gluesync-key.pem
`;

const dirs = new Map<string, string>();
const kit = (): string => dirs.get('kit') ?? '';
const certificatePath = (): string =>
  join(kit(), 'shared', 'gluesync-cert.pem');
const keyPath = (): string => join(kit(), 'shared', 'gluesync-key.pem');

const compose = () => ({
  services: {
    'reverse-proxy': {
      image: 'molo17/traefik:3.6.2',
      volumes: [
        '/var/run/docker.sock:/var/run/docker.sock',
        `${kit()}/proxy/traefik.yml:/etc/traefik/traefik.yml:ro,z`,
        `${kit()}/proxy/certs.yml:/etc/traefik/certs.yml:ro,z`,
        `${kit()}/shared/gluesync-cert.pem:/etc/traefik/gluesync-cert.pem:ro,z`,
        `${kit()}/shared/gluesync-key.pem:/etc/traefik/gluesync-key.pem:ro,z`,
      ],
    },
  },
});

const restarts = (failures = 0) => {
  const calls: Array<string> = [];

  return {
    calls,
    dependencies: {
      now: () => new Date('2026-12-17T10:00:00Z'),
      restartProxy: async (service: string) => {
        calls.push(service);
        if (calls.length <= failures) {
          throw new Error('the proxy did not start');
        }
      },
    },
  };
};

beforeEach(async () => {
  const folder = await mkdtemp(join(tmpdir(), 'proxy-certificate-'));
  dirs.set('kit', folder);
  process.env.CONDUCTOR_COMPOSE_BACKUP_DIR = join(folder, '.conductor');
  delete process.env.DR_PROXY_CERTIFICATE;
  delete process.env.BASE_PATH;
  await mkdir(join(folder, 'proxy'));
  await mkdir(join(folder, 'shared'));
  await writeFile(join(folder, 'proxy', 'traefik.yml'), TRAEFIK_YML);
  await writeFile(join(folder, 'proxy', 'certs.yml'), CERTS_YML);
  await writeFile(certificatePath(), KIT_CERTIFICATE_PEM);
  await writeFile(keyPath(), KIT_KEY, { mode: 0o644 });
});

// DR setup decides and runs at once in these tests: the 202 and the step after the recreate share one plan.
const ensureSiteProxyCertificate = async (
  composeFile: Readonly<object>,
  siteUrl: string,
  dependencies: Parameters<typeof planSiteProxyCertificate>[2],
): Promise<void> =>
  (
    await planSiteProxyCertificate(
      async () => composeFile,
      siteUrl,
      dependencies,
    )
  ).run();

const siteProxyRestarting = async (
  composeFile: Readonly<object>,
  siteUrl: string,
  now: Readonly<Date> = new Date(),
): Promise<ReadonlyArray<string>> =>
  (
    await planSiteProxyCertificate(async () => composeFile, siteUrl, {
      ...restarts().dependencies,
      now: () => new Date(now.getTime()),
    })
  ).restarting;

afterEach(async () => {
  await rm(kit(), { recursive: true, force: true });
});

after(() => {
  delete process.env.CONDUCTOR_COMPOSE_BACKUP_DIR;
});

describe('paths of the proxy', () => {
  it('reads short and long bind mounts, Windows targets included', () => {
    assert.deepEqual(
      bindMounts({
        volumes: [
          String.raw`./proxy:C:\etc\traefik:ro`,
          String.raw`\\.\pipe\docker_engine:\\.\pipe\docker_engine`,
          { type: 'bind', source: './shared', target: '/opt/gluesync/shared' },
          'named-volume',
          'certs:/etc/traefik/certs',
          'certs_v2.1:/etc/traefik/old:ro',
          { type: 'volume', source: 'certs', target: '/etc/traefik/more' },
          '/var/run/docker.sock:/var/run/docker.sock',
        ],
      }),
      [
        { source: './proxy', target: 'C:/etc/traefik' },
        { source: '//./pipe/docker_engine', target: '//./pipe/docker_engine' },
        { source: './shared', target: '/opt/gluesync/shared' },
        { source: '/var/run/docker.sock', target: '/var/run/docker.sock' },
      ],
    );
  });

  it('says that a dynamic file that is not YAML cannot be read, not that it names no certificate', async () => {
    await writeFile(join(kit(), 'proxy', 'certs.yml'), 'tls: [unclosed\n');

    assert.equal(certificateFilesOf('tls: [unclosed\n'), null);
    const located = await locateProxyCertificate(compose());
    assert.equal(located.kind, 'unavailable');
    assert.match(
      located.kind === 'unavailable' ? located.reason : '',
      /certs\.yml of the reverse proxy is not valid YAML/,
    );
  });

  it('maps a path of the container through its file mount or the deepest directory mount', () => {
    const mounts = [
      { source: './proxy', target: 'C:/etc/traefik' },
      { source: './shared', target: 'C:/opt/gluesync/shared' },
      { source: './cert.pem', target: '/etc/traefik/gluesync-cert.pem' },
      { source: './etc', target: '/etc' },
    ];

    assert.equal(
      hostPathOf(String.raw`C:\opt\gluesync\shared\gluesync-cert.pem`, mounts),
      './shared/gluesync-cert.pem',
    );
    assert.equal(
      hostPathOf(String.raw`c:\etc\traefik\certs.yml`, mounts),
      './proxy/certs.yml',
    );
    assert.equal(
      hostPathOf('/etc/traefik/gluesync-cert.pem', mounts),
      './cert.pem',
    );
    assert.equal(
      hostPathOf('/etc/traefik/certs.yml', mounts),
      './etc/traefik/certs.yml',
    );
    assert.equal(hostPathOf('/etcetera/x', mounts), null);
  });

  it('opens a relative host path, or one under BASE_PATH, under the kit folder', () => {
    process.env.BASE_PATH = '/srv/gluesync/';

    assert.equal(
      conductorPathOf('./shared/gluesync-cert.pem'),
      `${ROOT}/shared/gluesync-cert.pem`,
    );
    assert.equal(
      conductorPathOf('/srv/gluesync/shared/a.pem'),
      `${ROOT}/shared/a.pem`,
    );
    assert.equal(
      conductorPathOf('/srv/gluesync-other/a.pem'),
      '/srv/gluesync-other/a.pem',
    );
  });

  it('takes the default certificate of the store, else the first one listed', () => {
    assert.deepEqual(certificateFilesOf(CERTS_YML), {
      certFile: '/etc/traefik/gluesync-cert.pem',
      keyFile: '/etc/traefik/gluesync-key.pem',
    });
    assert.deepEqual(
      certificateFilesOf(
        'tls:\n  certificates:\n    - certFile: /c.pem\n      keyFile: /k.pem\n',
      ),
      { certFile: '/c.pem', keyFile: '/k.pem' },
    );
    assert.equal(certificateFilesOf('tls: {}\n'), null);
  });

  it('finds the certificate files of the kit through traefik.yml and certs.yml', async () => {
    assert.deepEqual(await locateProxyCertificate(compose()), {
      kind: 'found',
      files: {
        proxyService: 'reverse-proxy',
        certificatePath: certificatePath(),
        keyPath: keyPath(),
      },
    });
  });

  it('says why when the certificate is not mounted from the kit folder', async () => {
    const located = await locateProxyCertificate({
      services: {
        'reverse-proxy': {
          image: 'traefik:3',
          volumes: [compose().services['reverse-proxy'].volumes[2]],
        },
      },
    });

    assert.equal(located.kind, 'unavailable');
  });
});

describe('inspectProxyCertificate', () => {
  it('shows the certificate of the kit as one to replace', async () => {
    const state = await inspectProxyCertificate(compose(), 'compose');

    assert.equal(state.certificate?.sharedKitKey, true);
    assert.equal(state.canGenerate, true);
    assert.equal(state.automatic, true);
    assert.equal(state.reason, null);
  });

  it('never offers to replace a certificate of the customer', async () => {
    await writeFile(
      certificatePath(),
      generateProxyCertificate(['own.example.com']).certificatePem,
    );

    const state = await inspectProxyCertificate(compose(), 'compose');

    assert.equal(state.certificate?.sharedKitKey, false);
    assert.equal(state.canGenerate, false);
    assert.match(state.reason ?? '', /never replaces it/);
  });

  it('offers nothing for a certificate file it cannot read, as the replacement refuses it', async () => {
    await writeFile(certificatePath(), 'not a certificate\n');

    const state = await inspectProxyCertificate(compose(), 'compose');

    assert.equal(state.certificate, null);
    assert.equal(state.canGenerate, false);
    assert.match(state.reason ?? '', /cannot be read/);
    await assert.rejects(
      replaceProxyCertificate(
        compose(),
        ['a.example.com'],
        restarts().dependencies,
      ),
      ProxyCertificateRefusal,
    );
  });

  it('warns when the certificate has expired or ends within 30 days', async () => {
    const generated = generateProxyCertificate(
      ['a.example.com'],
      new Date('2026-12-17T10:00:00Z'),
    );
    await writeFile(certificatePath(), generated.certificatePem);
    await writeFile(keyPath(), generated.keyPem);
    const state = await inspectProxyCertificate(compose(), 'compose');
    const end = new Date(state.certificate?.notAfter ?? 0).getTime();
    const at = (days: number) =>
      inspectProxyCertificate(
        compose(),
        'compose',
        new Date(end - days * 24 * 3600 * 1000),
      );

    assert.deepEqual((await at(31)).warnings, []);
    assert.match((await at(10)).warnings.join(), /expires on/);
    assert.match((await at(-1)).warnings.join(), /expired on/);
  });

  it('tells to renew a certificate it does not replace where it comes from', async () => {
    await writeFile(
      certificatePath(),
      generateProxyCertificate(
        ['own.example.com'],
        new Date('2020-01-01T00:00:00Z'),
      ).certificatePem,
    );

    const state = await inspectProxyCertificate(
      compose(),
      'compose',
      new Date('2030-01-01T00:00:00Z'),
    );

    assert.equal(state.canGenerate, false);
    assert.match(
      state.warnings.join(),
      /expired on .*Renew it where it comes from/,
    );
  });

  it('warns when the key is not the one of the certificate, whoever made them', async () => {
    const own = generateProxyCertificate(['own.example.com']);
    await writeFile(certificatePath(), own.certificatePem);
    await writeFile(keyPath(), own.keyPem);
    assert.deepEqual(
      (await inspectProxyCertificate(compose(), 'compose')).warnings,
      [],
    );

    await writeFile(
      keyPath(),
      generateProxyCertificate(['own.example.com']).keyPem,
    );
    assert.match(
      (await inspectProxyCertificate(compose(), 'compose')).warnings.join(),
      /not the one of its certificate.*Put the right key back/,
    );

    await writeFile(certificatePath(), KIT_CERTIFICATE_PEM);
    assert.match(
      (await inspectProxyCertificate(compose(), 'compose')).warnings.join(),
      /not the one of its certificate.*Generate a new one/,
    );
  });

  it('says that a file is missing, not only that it cannot be written', async () => {
    await rm(keyPath());

    const state = await inspectProxyCertificate(compose(), 'compose');

    assert.equal(state.canGenerate, false);
    assert.match(state.reason ?? '', /is missing, or outside the folder/);
  });

  it('says that Swarm keeps its certificate in secrets', async () => {
    process.env.DR_PROXY_CERTIFICATE = 'keep';

    const state = await inspectProxyCertificate(compose(), 'swarm');

    assert.equal(state.canGenerate, false);
    assert.equal(state.automatic, false);
    assert.match(state.reason ?? '', /Swarm secrets/);
  });
});

describe('replaceProxyCertificate', () => {
  it('writes a certificate for the hosts over the kit one, backs it up, and restarts the proxy only when asked', async () => {
    const { calls, dependencies } = restarts();

    const replaced = await replaceProxyCertificate(
      compose(),
      ['site-a.example.com'],
      dependencies,
    );

    assert.deepEqual(calls, []);
    await replaced.restart();
    assert.deepEqual(calls, ['reverse-proxy']);
    assert.deepEqual(replaced.certificate.names, ['site-a.example.com']);
    assert.equal((await stat(keyPath())).mode % 0o1000, 0o600);
    assert.match(
      await readFile(keyPath(), 'utf8'),
      /^-----BEGIN PRIVATE KEY-----/,
    );

    const backups = join(kit(), '.conductor', 'proxy-certificate-backup');
    const [stamp] = await readdir(backups);
    assert.equal(stamp, '20261217T100000Z');
    assert.equal(
      await readFile(join(backups, stamp, 'gluesync-cert.pem'), 'utf8'),
      KIT_CERTIFICATE_PEM,
    );
    assert.equal(
      await readFile(join(backups, stamp, 'gluesync-key.pem'), 'utf8'),
      KIT_KEY,
    );

    const state = await inspectProxyCertificate(compose(), 'compose');
    assert.equal(state.certificate?.sha256, replaced.certificate.sha256);
    assert.equal(state.certificate?.generated, true);
    assert.equal(state.canGenerate, true);
  });

  it('replaces a certificate it generated, and refuses one of the customer without touching it', async () => {
    const { dependencies } = restarts();
    await replaceProxyCertificate(compose(), ['a.example.com'], dependencies);
    const second = await replaceProxyCertificate(
      compose(),
      ['b.example.com'],
      dependencies,
    );
    assert.deepEqual(second.certificate.names, ['b.example.com']);

    const own = generateProxyCertificate(['own.example.com']).certificatePem;
    await writeFile(certificatePath(), own);

    await assert.rejects(
      replaceProxyCertificate(compose(), ['c.example.com'], dependencies),
      ProxyCertificateRefusal,
    );
    assert.equal(await readFile(certificatePath(), 'utf8'), own);
  });

  it('records the certificate before its files, so a stop between them leaves one it still replaces', async () => {
    const { dependencies } = restarts();
    const first = await replaceProxyCertificate(
      compose(),
      ['a.example.com'],
      dependencies,
    );
    const second = await replaceProxyCertificate(
      compose(),
      ['b.example.com'],
      dependencies,
    );
    const recordFile = join(kit(), '.conductor', 'proxy-certificate.json');
    const record = JSON.parse(await readFile(recordFile, 'utf8'));
    assert.equal(record.sha256, second.certificate.sha256);
    assert.equal(record.previousSha256, first.certificate.sha256);

    // Stopped after the record of a third one, before its files
    await writeFile(
      recordFile,
      JSON.stringify({
        ...record,
        sha256: 'AB:CD',
        previousSha256: record.sha256,
      }),
    );
    const state = await inspectProxyCertificate(compose(), 'compose');

    assert.equal(state.certificate?.generated, true);
    assert.equal(state.canGenerate, true);
  });

  it('puts the previous files back and restarts again when the proxy does not start', async () => {
    const { calls, dependencies } = restarts(1);
    const replaced = await replaceProxyCertificate(
      compose(),
      ['a.example.com'],
      dependencies,
    );

    await assert.rejects(replaced.restart(), /did not start/);

    assert.deepEqual(calls, ['reverse-proxy', 'reverse-proxy']);
    assert.equal(
      await readFile(certificatePath(), 'utf8'),
      KIT_CERTIFICATE_PEM,
    );
    assert.equal(await readFile(keyPath(), 'utf8'), KIT_KEY);
    assert.equal((await stat(keyPath())).mode % 0o1000, 0o644);
    assert.equal(
      (await inspectProxyCertificate(compose(), 'compose')).certificate
        ?.generated,
      false,
    );
    await assert.rejects(
      stat(join(kit(), '.conductor', 'proxy-certificate.json')),
      /ENOENT/,
    );
  });

  // A file with the read-only attribute on Windows, an immutable one on Linux: it is read, never opened to write
  const refuseWritesTo = (path: string): void => {
    const { open } = fsp;
    mock.method(fsp, 'open', (...args: Parameters<typeof open>) =>
      args[0] === path && args[1] !== 'r'
        ? Promise.reject(
            Object.assign(new Error('EPERM: operation not permitted'), {
              code: 'EPERM',
            }),
          )
        : open(...args),
    );
  };

  it('leaves nothing for the next start when a file cannot be written', async () => {
    const recordFile = join(kit(), '.conductor', 'proxy-certificate.json');
    const { calls, dependencies } = restarts();
    const refused = async (path: string): Promise<void> => {
      const before = await Promise.all(
        [certificatePath(), keyPath()].map(file => readFile(file, 'utf8')),
      );
      const record = await readFile(recordFile, 'utf8').catch(() => null);
      refuseWritesTo(path);
      try {
        await assert.rejects(
          replaceProxyCertificate(compose(), ['b.example.com'], dependencies),
          /EPERM/,
        );
      } finally {
        mock.restoreAll();
      }

      assert.deepEqual(
        await Promise.all(
          [certificatePath(), keyPath()].map(file => readFile(file, 'utf8')),
        ),
        before,
      );
      assert.equal((await stat(keyPath())).mode % 0o1000, 0o644);
      // A record left pending would replace the certificate at the next start, for a request answered with an error
      assert.equal(
        await readFile(recordFile, 'utf8').catch(() => null),
        record,
      );
    };

    await refused(keyPath());
    await refused(certificatePath());
    await (
      await replaceProxyCertificate(compose(), ['a.example.com'], dependencies)
    ).restart();
    await chmod(keyPath(), 0o644);
    await refused(keyPath());
    await refused(certificatePath());

    assert.deepEqual(calls, ['reverse-proxy']);
  });
});

describe('ensureSiteProxyCertificate', () => {
  it('gives the proxy a certificate naming the host of the site, once', async () => {
    const { calls, dependencies } = restarts();

    await ensureSiteProxyCertificate(
      compose(),
      'https://[2001:db8::7]:1717',
      dependencies,
    );
    await ensureSiteProxyCertificate(
      compose(),
      'https://[2001:db8::7]:1717',
      dependencies,
    );

    assert.deepEqual(calls, ['reverse-proxy']);
    const state = await inspectProxyCertificate(compose(), 'compose');
    assert.deepEqual(state.certificate?.names, ['2001:DB8:0:0:0:0:0:7']);
  });

  it('generates again a certificate within 30 days of its end', async () => {
    const calls: Array<string> = [];
    const at = (now: string) => ({
      now: () => new Date(now),
      restartProxy: async (service: string) => {
        calls.push(service);
      },
    });
    const site = 'https://site-a.example.com:1717';

    await ensureSiteProxyCertificate(
      compose(),
      site,
      at('2026-12-17T10:00:00Z'),
    );
    const first = await inspectProxyCertificate(compose(), 'compose');
    const end = new Date(first.certificate?.notAfter ?? 0).getTime();
    await ensureSiteProxyCertificate(
      compose(),
      site,
      at(new Date(end - 31 * 24 * 3600 * 1000).toISOString()),
    );
    assert.equal(calls.length, 1);

    await ensureSiteProxyCertificate(
      compose(),
      site,
      at(new Date(end - 10 * 24 * 3600 * 1000).toISOString()),
    );
    assert.equal(calls.length, 2);
    const renewed = await inspectProxyCertificate(compose(), 'compose');
    assert.notEqual(renewed.certificate?.sha256, first.certificate?.sha256);
  });

  it('generates again a certificate whose key is not on disk any more', async () => {
    const { calls, dependencies } = restarts();
    const site = 'https://site-a.example.com:1717';
    await ensureSiteProxyCertificate(compose(), site, dependencies);
    await writeFile(
      keyPath(),
      generateProxyCertificate(['site-a.example.com']).keyPem,
    );

    await ensureSiteProxyCertificate(compose(), site, dependencies);

    assert.equal(calls.length, 2);
    assert.deepEqual(
      (await inspectProxyCertificate(compose(), 'compose', dependencies.now()))
        .warnings,
      [],
    );
  });

  it('names the proxy among the services that restart only when it will generate', async () => {
    const site = 'https://site-a.example.com:1717';
    const now = new Date('2026-12-17T10:00:00Z');

    assert.deepEqual(await siteProxyRestarting(compose(), site, now), [
      'reverse-proxy',
    ]);
    await ensureSiteProxyCertificate(compose(), site, restarts().dependencies);
    assert.deepEqual(await siteProxyRestarting(compose(), site, now), []);
    assert.deepEqual(
      await siteProxyRestarting(compose(), 'https://site-b.example.com', now),
      ['reverse-proxy'],
    );
    process.env.DR_PROXY_CERTIFICATE = 'keep';
    assert.deepEqual(
      await siteProxyRestarting(compose(), 'https://site-b.example.com', now),
      [],
    );
    assert.deepEqual(await siteProxyRestarting({}, site, now), []);
  });

  it('keeps the hosts a POST gave, after the one of the site', async () => {
    const { calls, dependencies } = restarts();
    await replaceProxyCertificate(
      compose(),
      ['dr-a.example.com', '10.0.0.1'],
      dependencies,
    );

    await ensureSiteProxyCertificate(
      compose(),
      'https://Site-A.example.com:1717',
      dependencies,
    );

    assert.equal(calls.length, 1);
    const state = await inspectProxyCertificate(compose(), 'compose');
    assert.deepEqual(state.certificate?.names, [
      'site-a.example.com',
      'dr-a.example.com',
      '10.0.0.1',
    ]);
  });

  it('never generates for a host a peer cannot connect to', async () => {
    const { calls, dependencies } = restarts();

    await ensureSiteProxyCertificate(
      compose(),
      'https://0.0.0.0:1717',
      dependencies,
    );

    assert.deepEqual(calls, []);
    assert.deepEqual(
      await siteProxyRestarting(compose(), 'https://0.0.0.0:1717'),
      [],
    );
    assert.equal(
      await readFile(certificatePath(), 'utf8'),
      KIT_CERTIFICATE_PEM,
    );
  });

  it('carries out the decision the 202 was given, made once', async () => {
    const { calls, dependencies } = restarts();
    const site = 'https://site-a.example.com:1717';
    const reads: Array<string> = [];
    const readCompose = async () => {
      reads.push('read');
      return compose();
    };

    const plan = await planSiteProxyCertificate(
      readCompose,
      site,
      dependencies,
    );
    // A change after the 202 does not change what was announced
    process.env.DR_PROXY_CERTIFICATE = 'keep';
    await plan.run();

    assert.deepEqual(plan.restarting, ['reverse-proxy']);
    assert.deepEqual(calls, ['reverse-proxy']);
    assert.equal(reads.length, 2);

    const none = await planSiteProxyCertificate(
      readCompose,
      site,
      dependencies,
    );
    await none.run();
    assert.deepEqual(none.restarting, []);
    assert.deepEqual(calls, ['reverse-proxy']);
  });

  it('announces nothing and does nothing when the compose file cannot be read', async () => {
    const { calls, dependencies } = restarts();

    const plan = await planSiteProxyCertificate(
      async () => {
        throw new Error('no compose file');
      },
      'https://site-a.example.com',
      dependencies,
    );
    await plan.run();

    assert.deepEqual(plan.restarting, []);
    assert.deepEqual(calls, []);
  });

  it('leaves the certificate alone with DR_PROXY_CERTIFICATE=keep', async () => {
    process.env.DR_PROXY_CERTIFICATE = 'keep';
    const { calls, dependencies } = restarts();

    await ensureSiteProxyCertificate(
      compose(),
      'https://site-a.example.com:1717',
      dependencies,
    );

    assert.deepEqual(calls, []);
    assert.equal(
      await readFile(certificatePath(), 'utf8'),
      KIT_CERTIFICATE_PEM,
    );
  });

  it('never throws, even when the proxy does not start', async () => {
    const { calls, dependencies } = restarts(2);

    await ensureSiteProxyCertificate(
      compose(),
      'https://site-a.example.com:1717',
      dependencies,
    );

    assert.equal(calls.length, 2);
    assert.equal(
      await readFile(certificatePath(), 'utf8'),
      KIT_CERTIFICATE_PEM,
    );
  });
});

describe('finishInterruptedReplacement', () => {
  const recordFile = (): string =>
    join(kit(), '.conductor', 'proxy-certificate.json');
  const readCompose = () => Promise.resolve(compose());

  it('does nothing when no replacement was interrupted', async () => {
    const { calls, dependencies } = restarts();

    assert.equal(
      await finishInterruptedReplacement(readCompose, dependencies),
      false,
    );
    const replaced = await replaceProxyCertificate(
      compose(),
      ['a.example.com'],
      dependencies,
    );
    await replaced.restart();

    assert.equal(
      await finishInterruptedReplacement(readCompose, dependencies),
      false,
    );
    assert.deepEqual(calls, ['reverse-proxy']);
  });

  it('restarts the proxy when only its restart was missing', async () => {
    const { calls, dependencies } = restarts();
    const { certificate } = await replaceProxyCertificate(
      compose(),
      ['a.example.com'],
      dependencies,
    );

    assert.equal(
      await finishInterruptedReplacement(readCompose, dependencies),
      true,
    );

    assert.deepEqual(calls, ['reverse-proxy']);
    const state = await inspectProxyCertificate(compose(), 'compose');
    assert.equal(state.certificate?.sha256, certificate.sha256);
    assert.equal(
      await finishInterruptedReplacement(readCompose, dependencies),
      false,
    );
  });

  it('generates again for the same hosts when the key was written without its certificate', async () => {
    const { calls, dependencies } = restarts();
    await replaceProxyCertificate(
      compose(),
      ['a.example.com', '10.0.0.5'],
      dependencies,
    );
    await writeFile(certificatePath(), KIT_CERTIFICATE_PEM);

    assert.equal(
      await finishInterruptedReplacement(readCompose, dependencies),
      true,
    );

    assert.deepEqual(calls, ['reverse-proxy']);
    const state = await inspectProxyCertificate(
      compose(),
      'compose',
      dependencies.now(),
    );
    assert.deepEqual(state.certificate?.names, ['a.example.com', '10.0.0.5']);
    assert.deepEqual(state.warnings, []);
  });

  it('tries again at the next start when the proxy does not restart', async () => {
    const failing = restarts(1);
    await replaceProxyCertificate(
      compose(),
      ['a.example.com'],
      failing.dependencies,
    );

    await assert.rejects(
      finishInterruptedReplacement(readCompose, failing.dependencies),
      /did not start/,
    );

    const { calls, dependencies } = restarts();
    assert.equal(
      await finishInterruptedReplacement(readCompose, dependencies),
      true,
    );
    assert.deepEqual(calls, ['reverse-proxy']);
  });

  it('leaves a certificate the customer put there meanwhile, and asks no more', async () => {
    const { calls, dependencies } = restarts();
    await replaceProxyCertificate(compose(), ['a.example.com'], dependencies);
    const own = generateProxyCertificate(['own.example.com']);
    await writeFile(certificatePath(), own.certificatePem);
    await writeFile(keyPath(), own.keyPem);

    assert.equal(
      await finishInterruptedReplacement(readCompose, dependencies),
      false,
    );

    assert.equal(await readFile(certificatePath(), 'utf8'), own.certificatePem);
    assert.deepEqual(calls, []);
    assert.equal(
      JSON.parse(await readFile(recordFile(), 'utf8')).pending,
      undefined,
    );
  });
});

describe('repairInterruptedFiles', () => {
  const readCompose = () => Promise.resolve(compose());
  // What the HTTPS server of the Conductor does with the two files at its start
  const loadPair = async () =>
    createSecureContext({
      cert: await readFile(certificatePath(), 'utf8'),
      key: await readFile(keyPath(), 'utf8'),
    });
  const stopBetweenTheFiles = async (): Promise<void> => {
    const { dependencies } = restarts();
    const first = await replaceProxyCertificate(
      compose(),
      ['a.example.com'],
      dependencies,
    );
    await first.restart();
    const previous = await readFile(certificatePath(), 'utf8');
    await replaceProxyCertificate(
      compose(),
      ['a.example.com', '10.0.0.5'],
      dependencies,
    );
    await writeFile(certificatePath(), previous);
  };

  it('leaves a pair the Conductor can start with, and the proxy to restart later', async () => {
    await stopBetweenTheFiles();
    await assert.rejects(loadPair(), /key values mismatch/);
    const { calls, dependencies } = restarts();

    assert.equal(await repairInterruptedFiles(readCompose, dependencies), true);

    await loadPair();
    assert.deepEqual(calls, []);
    const state = await inspectProxyCertificate(
      compose(),
      'compose',
      dependencies.now(),
    );
    assert.deepEqual(state.certificate?.names, ['a.example.com', '10.0.0.5']);

    assert.equal(
      await finishInterruptedReplacement(readCompose, dependencies),
      true,
    );
    assert.deepEqual(calls, ['reverse-proxy']);
    const finished = await inspectProxyCertificate(compose(), 'compose');
    assert.equal(finished.certificate?.sha256, state.certificate?.sha256);
  });

  it('writes nothing when no replacement was interrupted, or only the restart is missing', async () => {
    const { dependencies } = restarts();
    assert.equal(
      await repairInterruptedFiles(readCompose, dependencies),
      false,
    );
    await replaceProxyCertificate(compose(), ['a.example.com'], dependencies);
    const written = await readFile(certificatePath(), 'utf8');

    assert.equal(
      await repairInterruptedFiles(readCompose, dependencies),
      false,
    );
    assert.equal(await readFile(certificatePath(), 'utf8'), written);
  });

  it('leaves a certificate the customer put there meanwhile', async () => {
    await stopBetweenTheFiles();
    const own = generateProxyCertificate(['own.example.com']);
    await writeFile(certificatePath(), own.certificatePem);

    assert.equal(
      await repairInterruptedFiles(readCompose, restarts().dependencies),
      false,
    );
    assert.equal(await readFile(certificatePath(), 'utf8'), own.certificatePem);
  });

  it('lets the Conductor start when the compose file cannot be read', async () => {
    await stopBetweenTheFiles();

    assert.equal(
      await repairInterruptedFiles(
        () => Promise.reject(new Error('damaged')),
        restarts().dependencies,
      ),
      false,
    );
  });
});
