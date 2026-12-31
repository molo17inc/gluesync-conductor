import { createPrivateKey } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { basename, join } from 'node:path';
import { isMap, parseDocument } from 'yaml';

import type { RawComposeFile } from '../../models/composeFile.model';
import { getLogger } from '../../utils/logger';
import stripTrailingSlashes from '../../utils/stripTrailingSlashes';
import { getBackupDir } from '../composeFile/composeBackup/composeBackup';
import safeWriteFile from '../file/safeWriteFile/safeWriteFile';
import {
  ROOT_FOLDER_PATH,
  findProxyServiceName,
  resolveTraefikConfPath,
  restartProxyContainer,
} from '../healTraefikConf/healTraefikConf';
import {
  MAX_HOSTS,
  describeCertificate,
  generateProxyCertificate,
  parseCertificate,
  validateHosts,
} from '../proxyCertificateMaterial/proxyCertificateMaterial';
import type { ProxyCertificate } from '../proxyCertificateMaterial/proxyCertificateMaterial.model';
import {
  ProxyCertificateRefusal,
  SWARM_REASON,
} from './proxyCertificate.errors';
import type {
  GeneratedRecord,
  LocatedFiles,
  Mount,
  ProxyCertificateFiles,
  ProxyCertificateState,
  ReplacedCertificate,
} from './proxyCertificate.model';

export const LOG = '[proxy-certificate]';

/** `keep` turns off the certificate DR setup generates by itself. */
export const DR_PROXY_CERTIFICATE_ENV = 'DR_PROXY_CERTIFICATE';
const RECORD_FILE = 'proxy-certificate.json';
const BACKUP_SUBFOLDER = 'proxy-certificate-backup';
const DEFAULT_CERTS_FILE = '/etc/traefik/certs.yml';
const KEY_MODE = 0o600;

const isWindows = (): boolean =>
  process.env.IS_WINDOWS?.toLowerCase() === 'true';

export const isAutomatic = (): boolean =>
  process.env[DR_PROXY_CERTIFICATE_ENV]?.trim().toLowerCase() !== 'keep';

const slashes = (path: string): string => path.replaceAll('\\', '/');

// A Windows target (C:/...) is compared without case, a Linux one exactly
const samePath = (left: string, right: string): boolean =>
  /^[a-zA-Z]:\//.test(left)
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;

// A source that is a name, not a path, is a named volume: Docker keeps it, not the kit folder
const isNamedVolume = (source: string): boolean =>
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(source);

const shortMount = (volume: string): Mount | null => {
  // source:target[:options]; a Windows target starts with a drive letter
  const match = /^(.+?):((?:[a-zA-Z]:)?\/[^:]*)(?::[a-zA-Z,]+)?$/.exec(
    slashes(volume),
  );

  return match && !isNamedVolume(match[1])
    ? { source: match[1], target: match[2] }
    : null;
};

/** The bind mounts of a service, short and long syntax alike. */
export const bindMounts = (service: unknown): ReadonlyArray<Mount> => {
  const volumes = (service as { volumes?: unknown } | undefined)?.volumes;

  return (Array.isArray(volumes) ? volumes : []).flatMap(volume => {
    if (typeof volume === 'string') {
      const mount = shortMount(volume);
      return mount ? [mount] : [];
    }

    const { source, target, type } = (volume ?? {}) as Record<string, unknown>;

    return type !== 'volume' &&
      typeof source === 'string' &&
      typeof target === 'string'
      ? [{ source: slashes(source), target: slashes(target) }]
      : [];
  });
};

/** The host path behind a path of the container: its file mount, or the deepest directory mount holding it. */
export const hostPathOf = (
  containerPath: string,
  mounts: ReadonlyArray<Mount>,
): string | null => {
  const path = slashes(containerPath);
  const holding = mounts
    .filter(
      mount =>
        samePath(mount.target, path) ||
        samePath(path.slice(0, mount.target.length + 1), `${mount.target}/`),
    )
    .toSorted((left, right) => right.target.length - left.target.length);

  return holding.length === 0
    ? null
    : `${holding[0].source}${path.slice(holding[0].target.length)}`;
};

/**
 * Where the Conductor opens a host path: a relative one, or one under BASE_PATH, is under the
 * kit folder the Conductor mounts; any other is used as it is.
 */
export const conductorPathOf = (hostPath: string): string => {
  const base = stripTrailingSlashes(
    slashes(process.env.BASE_PATH?.trim() ?? ''),
  );

  if (hostPath.startsWith('.')) {
    return join(ROOT_FOLDER_PATH, hostPath.replace(/^\.\/?/, ''));
  }

  return base !== '' &&
    base !== '.' &&
    samePath(hostPath.slice(0, base.length + 1), `${base}/`)
    ? join(ROOT_FOLDER_PATH, hostPath.slice(base.length + 1))
    : hostPath;
};

const stringAt = (
  node: unknown,
  path: ReadonlyArray<string>,
): string | null => {
  const value = path.reduce<unknown>(
    (current, key) =>
      current !== null && typeof current === 'object'
        ? (current as Record<string, unknown>)[key]
        : undefined,
    node,
  );

  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
};

/** The default certificate of a Traefik dynamic file: the default store's, else the first listed. */
export const certificateFilesOf = (
  certsYaml: string,
): Readonly<{ certFile: string; keyFile: string }> | null => {
  const parsed = parseDocument(certsYaml);

  if (parsed.errors.length > 0) {
    return null;
  }

  const document = parsed.toJS() as unknown;
  const fromStore = ['certFile', 'keyFile'].map(key =>
    stringAt(document, ['tls', 'stores', 'default', 'defaultCertificate', key]),
  );
  const listedCertificates = (
    document as { tls?: { certificates?: unknown } } | null
  )?.tls?.certificates;
  const listed = Array.isArray(listedCertificates)
    ? listedCertificates[0]
    : undefined;
  const fromList = ['certFile', 'keyFile'].map(key => stringAt(listed, [key]));
  const [certFile, keyFile] = fromStore.every(Boolean) ? fromStore : fromList;

  return certFile && keyFile ? { certFile, keyFile } : null;
};

// The dynamic file Traefik reads: providers.file.filename of traefik.yml, else the kits' default
const certsFileOf = (traefikYaml: string | null): string => {
  if (traefikYaml === null) {
    return DEFAULT_CERTS_FILE;
  }

  const document = parseDocument(traefikYaml);

  return isMap(document.contents)
    ? (stringAt(document.toJS(), ['providers', 'file', 'filename']) ??
        DEFAULT_CERTS_FILE)
    : DEFAULT_CERTS_FILE;
};

const readIfExists = (path: string): Promise<string | null> =>
  readFile(path, 'utf8').catch(() => null);

/**
 * Finds the files the proxy serves as its default certificate, through its compose service:
 * traefik.yml names the dynamic file, which names the certificate and its key, each mapped
 * through the bind mounts of the proxy to the kit folder of the Conductor.
 */
export const locateProxyCertificate = async (
  compose: Readonly<Partial<RawComposeFile>>,
): Promise<LocatedFiles> => {
  const proxyService = findProxyServiceName(compose);

  if (!proxyService) {
    return {
      kind: 'unavailable',
      reason: 'The compose file has no reverse-proxy service.',
    };
  }

  const service = compose.services?.[proxyService];
  const mounts = bindMounts(service);
  const traefikPath = resolveTraefikConfPath(service);
  const certsFile = certsFileOf(
    traefikPath ? await readIfExists(traefikPath) : null,
  );
  const certsHostPath = hostPathOf(certsFile, mounts);
  const certsYaml = certsHostPath
    ? await readIfExists(conductorPathOf(certsHostPath))
    : null;
  if (certsYaml !== null && parseDocument(certsYaml).errors.length > 0) {
    return {
      kind: 'unavailable',
      reason: `${basename(certsFile)} of the reverse proxy is not valid YAML.`,
    };
  }

  const files = certsYaml === null ? null : certificateFilesOf(certsYaml);

  if (!files) {
    return {
      kind: 'unavailable',
      reason: `The reverse proxy names no default certificate in ${basename(certsFile)}.`,
    };
  }

  const [certificateHost, keyHost] = [files.certFile, files.keyFile].map(path =>
    hostPathOf(path, mounts),
  );

  if (!certificateHost || !keyHost) {
    return {
      kind: 'unavailable',
      reason:
        'The certificate of the reverse proxy is not mounted from the kit folder.',
    };
  }

  const certificatePath = conductorPathOf(certificateHost);
  const keyPath = conductorPathOf(keyHost);
  const reachable = await Promise.all(
    [certificatePath, keyPath].map(path =>
      stat(path).then(
        () => true,
        () => false,
      ),
    ),
  );

  return reachable.every(Boolean)
    ? { kind: 'found', files: { proxyService, certificatePath, keyPath } }
    : {
        kind: 'unavailable',
        reason:
          'The certificate of the reverse proxy, or its key, is missing, or outside the folder the Conductor can write.',
      };
};

const recordPath = async (): Promise<string> =>
  join(await getBackupDir(), RECORD_FILE);

export const readGeneratedRecord =
  async (): Promise<GeneratedRecord | null> => {
    const text = await readIfExists(await recordPath());

    try {
      const record =
        text === null ? null : (JSON.parse(text) as Partial<GeneratedRecord>);
      return typeof record?.sha256 === 'string'
        ? (record as GeneratedRecord)
        : null;
    } catch {
      getLogger().warn(
        `${LOG} ${RECORD_FILE} is not JSON: the certificate is not taken as generated`,
      );
      return null;
    }
  };

const OWN_CERTIFICATE =
  'The reverse proxy serves a certificate of its own: the Conductor never replaces it. Give it a certificate that names this site, or trust it as it is.';

const UNREADABLE = 'The certificate file cannot be read.';

const refusalOf = (certificate: ProxyCertificate | null): string | null => {
  if (certificate === null) {
    return UNREADABLE;
  }

  return certificate.sharedKitKey || certificate.generated
    ? null
    : OWN_CERTIFICATE;
};

const describeFile = async (
  files: ProxyCertificateFiles,
  record: GeneratedRecord | null,
): Promise<ProxyCertificate | null> => {
  const pem = await readIfExists(files.certificatePath);

  try {
    if (pem === null) {
      return null;
    }

    const described = describeCertificate(pem, record?.sha256 ?? null);

    return !described.generated &&
      typeof record?.previousSha256 === 'string' &&
      described.sha256 === record.previousSha256
      ? { ...described, generated: true }
      : described;
  } catch (error) {
    getLogger().warn(
      `${LOG} ${files.certificatePath} cannot be read as a certificate: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
};

/** A pair that does not match is served by no proxy: Traefik then answers HTTPS with no certificate at all. */
const hasItsKey = async (
  files: ProxyCertificateFiles,
  certificate: Readonly<ProxyCertificate>,
): Promise<boolean> => {
  const key = await readIfExists(files.keyPath);

  try {
    return (
      key !== null &&
      parseCertificate(certificate.pem).checkPrivateKey(createPrivateKey(key))
    );
  } catch {
    return false;
  }
};

const keyWarnings = (
  hasKey: boolean,
  replaceable: boolean,
): ReadonlyArray<string> =>
  hasKey
    ? []
    : [
        `The key file of the reverse proxy is not the one of its certificate: once restarted, the proxy cannot answer HTTPS. ${
          replaceable
            ? 'Generate a new one, and trust it on the peer site.'
            : 'Put the right key back.'
        }`,
      ];

// A generated certificate this close to its end is generated again by DR setup.
const RENEW_BEFORE_MILLIS = 30 * 24 * 60 * 60 * 1000;

const expiresSoon = (
  certificate: Readonly<ProxyCertificate>,
  now: Readonly<Date>,
): boolean =>
  new Date(certificate.notAfter).getTime() - now.getTime() <
  RENEW_BEFORE_MILLIS;

const expiryWarnings = (
  certificate: Readonly<ProxyCertificate>,
  now: Readonly<Date>,
  replaceable: boolean,
): ReadonlyArray<string> => {
  const advice = replaceable
    ? 'Generate a new one, and trust it on the peer site.'
    : 'Renew it where it comes from (the Conductor does not replace it), and trust the new one on the peer site.';

  if (new Date(certificate.notAfter).getTime() <= now.getTime()) {
    return [
      `The certificate of the reverse proxy expired on ${certificate.notAfter}: the peer site refuses it. ${advice}`,
    ];
  }

  return expiresSoon(certificate, now)
    ? [
        `The certificate of the reverse proxy expires on ${certificate.notAfter}. ${advice}`,
      ]
    : [];
};

/** What the proxy of this site serves, and whether the Conductor may replace it. */
export const inspectProxyCertificate = async (
  compose: Readonly<Partial<RawComposeFile>>,
  orchestratorMode: 'compose' | 'swarm',
  now: Readonly<Date> = new Date(),
): Promise<ProxyCertificateState> => {
  const base = { automatic: isAutomatic(), warnings: [] };

  if (orchestratorMode === 'swarm') {
    return {
      ...base,
      certificate: null,
      canGenerate: false,
      reason: SWARM_REASON,
    };
  }

  const located = await locateProxyCertificate(compose);

  if (located.kind === 'unavailable') {
    return {
      ...base,
      certificate: null,
      canGenerate: false,
      reason: located.reason,
    };
  }

  const certificate = await describeFile(
    located.files,
    await readGeneratedRecord(),
  );
  const refusal = refusalOf(certificate);

  return {
    ...base,
    certificate,
    canGenerate: refusal === null,
    reason: refusal,
    warnings:
      certificate === null
        ? []
        : [
            ...keyWarnings(
              await hasItsKey(located.files, certificate),
              refusal === null,
            ),
            ...expiryWarnings(certificate, now, refusal === null),
          ],
  };
};

// 20261217T134501Z
const utcStamp = (now: Readonly<Date>): string =>
  now
    .toISOString()
    .replaceAll(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');

type Snapshot = Readonly<{
  certificate: string;
  key: string;
  /** The mode the key file is left with */
  keyMode: number;
  record: string | null;
}>;

const snapshotOf = async (files: ProxyCertificateFiles): Promise<Snapshot> => ({
  certificate: await readFile(files.certificatePath, 'utf8'),
  key: await readFile(files.keyPath, 'utf8'),
  keyMode: (await stat(files.keyPath)).mode % 0o1000,
  record: await readIfExists(await recordPath()),
});

const backUp = async (
  files: ProxyCertificateFiles,
  now: Readonly<Date>,
): Promise<string> => {
  const folder = join(await getBackupDir(), BACKUP_SUBFOLDER, utcStamp(now));
  const keyCopy = join(folder, basename(files.keyPath));

  await mkdir(folder, { recursive: true, mode: 0o700 });
  await copyFile(
    files.certificatePath,
    join(folder, basename(files.certificatePath)),
  );
  await copyFile(files.keyPath, keyCopy);

  if (!isWindows()) {
    await chmod(keyCopy, KEY_MODE).catch((error: unknown) => {
      getLogger().warn(
        { error },
        `${LOG} the copy of the key in ${folder} keeps the mode of the original`,
      );
    });
  }

  return folder;
};

// In place: the proxy mounts each file on its own, and keeps the inode it was mounted with. The
// mode is narrowed first, so the new key is never readable under the mode of the old file, and
// set to the one asked for once the content is written (the previous one, on a rollback).
const writeKey = async (
  path: string,
  pem: string,
  mode: number,
): Promise<void> => {
  if (!isWindows()) {
    await chmod(path, KEY_MODE);
  }

  await safeWriteFile(path, pem, { mode: 'in-place' });

  if (!isWindows() && mode !== KEY_MODE) {
    await chmod(path, mode);
  }
};

const writeRecord = async (record: string | null): Promise<void> => {
  if (record === null) {
    await rm(await recordPath(), { force: true });
  } else {
    await safeWriteFile(await recordPath(), record);
  }
};

const writeCertificateFiles = async (
  files: ProxyCertificateFiles,
  snapshot: Readonly<Snapshot>,
): Promise<void> => {
  await writeKey(files.keyPath, snapshot.key, snapshot.keyMode);
  await safeWriteFile(files.certificatePath, snapshot.certificate, {
    mode: 'in-place',
  });
};

const recordText = (record: GeneratedRecord): string =>
  `${JSON.stringify(record, null, 2)}\n`;

const recordDone = (record: GeneratedRecord): Promise<void> =>
  writeRecord(recordText({ ...record, pending: undefined })).catch(
    (error: unknown) => {
      getLogger().warn(
        { error },
        `${LOG} ${RECORD_FILE} still says the replacement is not finished: the proxy restarts once more at the next start`,
      );
    },
  );

const restoreKey = async (
  path: string,
  snapshot: Readonly<Snapshot>,
): Promise<void> => {
  if ((await readIfExists(path)) !== snapshot.key) {
    await writeKey(path, snapshot.key, snapshot.keyMode);
  } else if (
    !isWindows() &&
    (await stat(path)).mode % 0o1000 !== snapshot.keyMode
  ) {
    await chmod(path, snapshot.keyMode);
  }
};

// A new certificate is recorded before its files are written, and the previous files are put
// back before their record: a Conductor stopped half-way still takes the files on disk as its own.
// A file that still has its previous content is not written: the one that could not be written is
// often one that never can (read-only), and a record left pending would replace the certificate at
// the next start.
const restoreFiles = async (
  files: ProxyCertificateFiles,
  snapshot: Readonly<Snapshot>,
): Promise<void> => {
  await restoreKey(files.keyPath, snapshot);
  if ((await readIfExists(files.certificatePath)) !== snapshot.certificate) {
    await safeWriteFile(files.certificatePath, snapshot.certificate, {
      mode: 'in-place',
    });
  }
  await writeRecord(snapshot.record);
};

export type ReplaceDependencies = Readonly<{
  restartProxy: (service: string) => Promise<void>;
  now: () => Date;
}>;

const defaultDependencies: ReplaceDependencies = {
  restartProxy: restartProxyContainer,
  now: () => new Date(),
};

/**
 * Generates a certificate for `hosts` and writes it, with its key, over the default certificate
 * of the proxy, when that one is the shared kit certificate or one the Conductor generated: a
 * certificate of the customer's own is refused (`ProxyCertificateRefusal`). The files are backed
 * up first under `.conductor/proxy-certificate-backup/<UTC>`, and put back when a write fails.
 * The proxy is restarted only by the returned `restart`, so a caller reached through the proxy
 * can be answered first. Callers hold the lock of the container actions.
 */
export const replaceProxyCertificate = async (
  compose: Readonly<Partial<RawComposeFile>>,
  hosts: ReadonlyArray<string>,
  dependencies: ReplaceDependencies = defaultDependencies,
): Promise<ReplacedCertificate> => {
  const logger = getLogger();
  const located = await locateProxyCertificate(compose);

  if (located.kind === 'unavailable') {
    throw new ProxyCertificateRefusal(located.reason);
  }

  const { files } = located;
  const current = await describeFile(files, await readGeneratedRecord());
  const refusal = refusalOf(current);

  if (refusal !== null) {
    throw new ProxyCertificateRefusal(refusal);
  }

  const now = dependencies.now();
  const before = await snapshotOf(files);
  const backup = await backUp(files, now);
  const generated = generateProxyCertificate(hosts, now);
  const certificate = describeCertificate(generated.certificatePem, null);
  const record: GeneratedRecord = {
    sha256: certificate.sha256,
    hosts,
    generatedAt: now.toISOString(),
    previousSha256: current?.generated ? current.sha256 : null,
    pending: true,
  };

  // Written whole or not at all: when it fails, nothing on disk has changed
  await writeRecord(recordText(record));

  try {
    await writeCertificateFiles(files, {
      certificate: generated.certificatePem,
      key: generated.keyPem,
      keyMode: KEY_MODE,
      record: recordText(record),
    });
  } catch (error) {
    await restoreFiles(files, before).catch((restoreError: unknown) => {
      logger.error(
        { error: restoreError },
        `${LOG} the previous certificate of ${files.proxyService} cannot be put back: its files are in ${backup}`,
      );
    });
    throw error;
  }

  logger.warn(
    `${LOG} replaced the certificate of ${files.proxyService} (${current?.sharedKitKey ? 'the shared kit certificate' : 'one the Conductor generated'}) with ${certificate.sha256} for ${hosts.join(', ')}; previous files in ${backup}`,
  );

  const restart = async (): Promise<void> => {
    logger.info(
      `${LOG} restarting ${files.proxyService} to serve ${certificate.sha256}`,
    );
    try {
      await dependencies.restartProxy(files.proxyService);
    } catch (error) {
      logger.error(
        { error },
        `${LOG} ${files.proxyService} did not restart: putting the previous certificate back`,
      );
      try {
        await restoreFiles(files, before);
      } catch (writeError) {
        logger.error(
          { error: writeError },
          `${LOG} the previous certificate of ${files.proxyService} cannot be put back: its files are in ${backup}`,
        );
        throw error;
      }
      try {
        await dependencies.restartProxy(files.proxyService);
      } catch (restartError) {
        logger.error(
          { error: restartError },
          `${LOG} the previous certificate of ${files.proxyService} is back, but the proxy did not restart`,
        );
        throw error;
      }
      logger.warn(
        `${LOG} ${files.proxyService} serves the previous certificate again`,
      );
      throw error;
    }
    await recordDone(record);
  };

  return {
    certificate: { ...certificate, generated: true },
    proxyService: files.proxyService,
    restart,
  };
};

type InterruptedReplacement = Readonly<{
  located: LocatedFiles;
  current: ProxyCertificate | null;
  /** Both files are the ones of the record: only the restart of the proxy is missing. */
  filesInPlace: boolean;
}>;

const interruptedReplacement = async (
  compose: Readonly<Partial<RawComposeFile>>,
  record: GeneratedRecord,
): Promise<InterruptedReplacement> => {
  const located = await locateProxyCertificate(compose);
  const current =
    located.kind === 'found' ? await describeFile(located.files, record) : null;

  return {
    located,
    current,
    filesInPlace:
      located.kind === 'found' &&
      current?.sha256 === record.sha256 &&
      (await hasItsKey(located.files, current)),
  };
};

/**
 * Before the server of the Conductor starts: when the previous one was stopped between the key and the certificate, both
 * are generated again for the same hosts. The Conductor serves its API, and reaches Core Hub, with these very files, read
 * once at its start: with a key that is not the one of the certificate it does not start, or answers no request until it
 * is restarted. The record stays `pending`: `finishInterruptedReplacement` restarts the proxy once Docker can be asked.
 * Never rejects; resolves true when it wrote the files.
 */
export const repairInterruptedFiles = async (
  readCompose: () => Promise<Readonly<Partial<RawComposeFile>>>,
  dependencies: ReplaceDependencies = defaultDependencies,
): Promise<boolean> => {
  const logger = getLogger();

  try {
    const record = await readGeneratedRecord();

    if (!record?.pending) {
      return false;
    }

    const compose = await readCompose();
    const { located, current, filesInPlace } = await interruptedReplacement(
      compose,
      record,
    );
    const check = validateHosts(record.hosts);

    if (
      filesInPlace ||
      located.kind !== 'found' ||
      refusalOf(current) !== null ||
      !check.valid
    ) {
      return false;
    }

    logger.warn(
      `${LOG} the Conductor stopped while it wrote the certificate: generating it again before the server starts`,
    );
    await replaceProxyCertificate(compose, check.hosts, dependencies);
    return true;
  } catch (error) {
    logger.error(
      { error },
      `${LOG} the certificate the Conductor was stopped in cannot be generated again now`,
    );
    return false;
  }
};

/**
 * Finishes, at startup, a replacement the previous Conductor was stopped in (its record is still `pending`): the proxy
 * restarts when both files are in place, as `repairInterruptedFiles` leaves them, else a certificate is generated again for
 * the same hosts, since a key without its certificate leaves the site without HTTPS from the next start of the proxy.
 * Resolves true when it did something; rejects when the proxy does not restart, and the next start tries again. Callers
 * hold the lock of the container actions.
 */
export const finishInterruptedReplacement = async (
  readCompose: () => Promise<Readonly<Partial<RawComposeFile>>>,
  dependencies: ReplaceDependencies = defaultDependencies,
): Promise<boolean> => {
  const record = await readGeneratedRecord();

  if (!record?.pending) {
    return false;
  }

  const logger = getLogger();
  const compose = await readCompose();
  const { located, current, filesInPlace } = await interruptedReplacement(
    compose,
    record,
  );

  if (located.kind === 'found' && filesInPlace) {
    logger.warn(
      `${LOG} the Conductor stopped before the restart of ${located.files.proxyService}: restarting it to serve ${record.sha256}`,
    );
    await dependencies.restartProxy(located.files.proxyService);
    await recordDone(record);
    return true;
  }

  const refusal =
    located.kind === 'found' ? refusalOf(current) : located.reason;
  const check = validateHosts(record.hosts);

  if (refusal !== null || !check.valid) {
    logger.warn(
      `${LOG} the Conductor stopped while it replaced the certificate, which is left as it is: ${refusal ?? 'the hosts recorded are not valid'}`,
    );
    await recordDone(record);
    return false;
  }

  logger.warn(
    `${LOG} the Conductor stopped while it replaced the certificate: generating it again`,
  );
  await (
    await replaceProxyCertificate(compose, check.hosts, dependencies)
  ).restart();
  return true;
};

const namesHost = (
  certificate: Readonly<ProxyCertificate>,
  host: string,
): boolean => {
  const parsed = parseCertificate(certificate.pem);

  return isIP(host) === 0
    ? parsed.checkHost(host, { wildcards: false }) !== undefined
    : parsed.checkIP(host) !== undefined;
};

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname.replace(/^\[(.*)\]$/, '$1') || null;
  } catch {
    return null;
  }
};

type SiteDecision =
  | Readonly<{
      generate: true;
      hosts: ReadonlyArray<string>;
      proxyService: string;
    }>
  | Readonly<{ generate: false; message: string }>;

/** Whether DR setup gives the proxy a certificate naming the host of `siteUrl`, and why not. */
const decideSiteProxyCertificate = async (
  compose: Readonly<Partial<RawComposeFile>>,
  siteUrl: string,
  now: Readonly<Date>,
): Promise<SiteDecision> => {
  const host = hostOf(siteUrl);

  if (!isAutomatic()) {
    return {
      generate: false,
      message: `${DR_PROXY_CERTIFICATE_ENV}=keep: the certificate of the proxy is left as it is`,
    };
  }

  if (host === null) {
    return {
      generate: false,
      message:
        'no host in the URL of this site: the certificate of the proxy is left as it is',
    };
  }

  const located = await locateProxyCertificate(compose);

  if (located.kind === 'unavailable') {
    return { generate: false, message: `left as it is: ${located.reason}` };
  }

  const record = await readGeneratedRecord();
  const certificate = await describeFile(located.files, record);
  const refusal = refusalOf(certificate);

  if (refusal !== null || certificate === null) {
    return {
      generate: false,
      message: `left as it is: ${refusal ?? UNREADABLE}`,
    };
  }

  if (
    certificate.generated &&
    namesHost(certificate, host) &&
    !expiresSoon(certificate, now) &&
    (await hasItsKey(located.files, certificate))
  ) {
    return {
      generate: false,
      message: `nothing to change: the certificate already names ${host}`,
    };
  }

  // The hosts given to POST before are kept, after the one of this site; one that is no host is dropped
  const recorded: ReadonlyArray<unknown> =
    certificate.generated && Array.isArray(record?.hosts) ? record.hosts : [];
  const previous = recorded.filter(
    (name): name is string =>
      typeof name === 'string' && validateHosts([name]).valid,
  );
  const check = validateHosts(
    [host, ...previous.filter(name => name !== host)].slice(0, MAX_HOSTS),
  );

  if (!check.valid) {
    return {
      generate: false,
      message: `left as it is: ${check.problems.join('; ')}`,
    };
  }

  return {
    generate: true,
    hosts: check.hosts,
    proxyService: located.files.proxyService,
  };
};

// eslint-disable-next-line functional/no-mixed-types
export type SiteProxyPlan = Readonly<{
  /** The proxy service, when it will restart */
  restarting: ReadonlyArray<string>;
  /** Writes the certificate decided and restarts the proxy; never throws */
  run: () => Promise<void>;
}>;

/**
 * Decides, once, whether DR setup gives the proxy a certificate naming the host of `siteUrl`: the
 * 202 names the proxy in `restarting` from this decision, and `run`, called once the services are
 * recreated, carries out the same one with the compose file read again. Nothing is generated when
 * DR_PROXY_CERTIFICATE=keep, or when a certificate the Conductor generated already names that host
 * and is not within 30 days of its end. Never throws: DR setup goes on whatever happens here.
 */
export const planSiteProxyCertificate = async (
  readCompose: () => Promise<Readonly<Partial<RawComposeFile>>>,
  siteUrl: string,
  dependencies: ReplaceDependencies = defaultDependencies,
): Promise<SiteProxyPlan> => {
  const logger = getLogger();
  const decision = await readCompose()
    .then(compose =>
      decideSiteProxyCertificate(compose, siteUrl, dependencies.now()),
    )
    .catch(
      (error: unknown): SiteDecision => ({
        generate: false,
        message: `left as it is: ${error instanceof Error ? error.message : String(error)}`,
      }),
    );

  if (!decision.generate) {
    return {
      restarting: [],
      run: async () => {
        logger.info(`${LOG} ${decision.message}`);
      },
    };
  }

  return {
    restarting: [decision.proxyService],
    run: async () => {
      try {
        const replaced = await replaceProxyCertificate(
          await readCompose(),
          decision.hosts,
          dependencies,
        );
        await replaced.restart();
      } catch (error) {
        logger.warn(
          { error },
          `${LOG} DR setup goes on without a certificate of this site (${error instanceof Error ? error.message : String(error)}): generate one with POST /disaster-recovery/proxy-certificate`,
        );
      }
    },
  };
};
