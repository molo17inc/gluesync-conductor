import {
  X509Certificate,
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from 'node:crypto';
import { isIP } from 'node:net';

import {
  bitString,
  boolean,
  explicit,
  implicit,
  ipAddressBytes,
  objectIdentifier,
  octetString,
  sequence,
  set,
  smallInteger,
  time,
  unsignedInteger,
  utf8String,
} from '../derEncoding/derEncoding';
import type {
  GeneratedCertificate,
  HostsCheck,
  ProxyCertificate,
} from './proxyCertificateMaterial.model';

/**
 * SHA-256 of the SubjectPublicKeyInfo of the default certificate of the Gluesync kits
 * (`CN=gluesync.com`). Its private key is committed with every kit, so a proxy that presents it
 * proves nothing: it is the one certificate this Conductor replaces without being told which.
 */
export const SHARED_KIT_SPKI_SHA256 =
  '15af6c1fc0f96ea03753a4dabf34e458f621776050358f3291a2cca2d7879414';

export const MAX_HOSTS = 10;

const VALIDITY_DAYS = 825;
const BACKDATE_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const SERIAL_BYTES = 16;
const MAX_DNS_NAME_LENGTH = 253;
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

const OID = {
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extendedKeyUsage: '2.5.29.37',
  subjectAlternativeName: '2.5.29.17',
  serverAuth: '1.3.6.1.5.5.7.3.1',
} as const;

// GeneralName tags of the subject alternative names (RFC 5280 4.2.1.6)
const DNS_NAME_TAG = 2;
const IP_ADDRESS_TAG = 7;
// keyUsage digitalSignature: the first bit, seven unused
const DIGITAL_SIGNATURE = Buffer.from([0x80]);

// An IPv6 literal may come bracketed, as it is written in a URL
const unbracketed = (host: string): string =>
  host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;

const isDnsName = (host: string): boolean =>
  host.length <= MAX_DNS_NAME_LENGTH &&
  !/^[0-9.]+$/.test(host) &&
  host.split('.').every(label => DNS_LABEL.test(label));

// No zone index (fe80::1%eth0 names an interface of this host) and no unspecified address
const UNSPECIFIED = new Set(['0.0.0.0', '::']);

const isUsableHost = (host: string): boolean => {
  if (host.includes('%') || UNSPECIFIED.has(host)) {
    return false;
  }

  return isIP(host) !== 0 || isDnsName(host);
};

/**
 * The hosts a certificate is asked for: 1 to 10 DNS names (lower-cased, no wildcard) or IP
 * addresses, without duplicates. Every problem is listed, not just the first.
 */
export const validateHosts = (input: unknown): HostsCheck => {
  if (!Array.isArray(input) || input.length === 0) {
    return { valid: false, problems: ['hosts: give at least one host'] };
  }

  if (input.length > MAX_HOSTS) {
    return {
      valid: false,
      problems: [`hosts: at most ${MAX_HOSTS}, not ${input.length}`],
    };
  }

  const normalized = input.map(value =>
    typeof value === 'string' ? unbracketed(value.trim().toLowerCase()) : '',
  );
  const problems = normalized.flatMap((host, index) =>
    isUsableHost(host)
      ? []
      : [
          `hosts[${index}]: "${String(input[index])}" is neither a DNS name nor an IP address a peer can connect to`,
        ],
  );

  return problems.length > 0
    ? { valid: false, problems }
    : { valid: true, hosts: [...new Set(normalized)] };
};

const extension = (
  oid: string,
  critical: boolean,
  value: Readonly<Buffer>,
): Buffer =>
  sequence([
    objectIdentifier(oid),
    ...(critical ? [boolean(true)] : []),
    octetString(value),
  ]);

const generalName = (host: string): Buffer =>
  isIP(host) === 0
    ? implicit(DNS_NAME_TAG, Buffer.from(host, 'ascii'))
    : implicit(IP_ADDRESS_TAG, ipAddressBytes(host));

const commonName = (host: string): Buffer =>
  sequence([
    set([sequence([objectIdentifier(OID.commonName), utf8String(host)])]),
  ]);

// Positive and minimal: the first byte is kept in 0x40..0x7f, never 0 and never negative
const serialNumber = (): Buffer => {
  const bytes = randomBytes(SERIAL_BYTES);

  return Buffer.concat([
    Buffer.from([(bytes[0] % 0x40) + 0x40]),
    bytes.subarray(1),
  ]);
};

/**
 * A self-signed ECDSA P-256 certificate for `hosts`, valid 825 days from five minutes ago:
 * `CN` is the first host, the subject alternative names are all of them, CA:false, server
 * authentication only. Only checked hosts are accepted (see `validateHosts`).
 */
export const generateProxyCertificate = (
  hosts: ReadonlyArray<string>,
  now: Readonly<Date> = new Date(),
): GeneratedCertificate => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const notBefore = new Date(now.getTime() - BACKDATE_MS);
  const notAfter = new Date(notBefore.getTime() + VALIDITY_DAYS * DAY_MS);
  const name = commonName(hosts[0]);
  const signatureAlgorithm = sequence([objectIdentifier(OID.ecdsaWithSha256)]);
  const extensions = sequence([
    extension(OID.basicConstraints, true, sequence([])),
    extension(OID.keyUsage, true, bitString(DIGITAL_SIGNATURE, 7)),
    extension(
      OID.extendedKeyUsage,
      false,
      sequence([objectIdentifier(OID.serverAuth)]),
    ),
    extension(
      OID.subjectAlternativeName,
      false,
      sequence(hosts.map(generalName)),
    ),
  ]);

  const tbsCertificate = sequence([
    explicit(0, smallInteger(2)),
    unsignedInteger(serialNumber()),
    signatureAlgorithm,
    name,
    sequence([time(notBefore), time(notAfter)]),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    explicit(3, extensions),
  ]);
  const signature = sign('sha256', tbsCertificate, privateKey);
  const certificate = new X509Certificate(
    sequence([tbsCertificate, signatureAlgorithm, bitString(signature)]),
  );

  return {
    certificatePem: certificate.toString(),
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
};

const FIRST_CERTIFICATE =
  /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/;

/** The first certificate of a PEM file (the leaf, in a chain). Throws when there is none. */
export const parseCertificate = (pem: string): X509Certificate => {
  const first = FIRST_CERTIFICATE.exec(pem);

  if (!first) {
    throw new Error('no PEM certificate found');
  }

  return new X509Certificate(first[0]);
};

export const spkiSha256 = (certificate: Readonly<X509Certificate>): string =>
  createHash('sha256')
    .update(certificate.publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');

export const hasSharedKitKey = (
  certificate: Readonly<X509Certificate>,
): boolean => spkiSha256(certificate) === SHARED_KIT_SPKI_SHA256;

// "DNS:a.example, IP Address:10.0.0.1": the DNS names and IP addresses only
const alternativeNames = (
  certificate: Readonly<X509Certificate>,
): ReadonlyArray<string> =>
  (certificate.subjectAltName ?? '').split(', ').flatMap(entry => {
    const match = /^(DNS|IP Address):(.+)$/.exec(entry);
    return match ? [match[2]] : [];
  });

/** What the routes show of a certificate; `generatedSha256` is the fingerprint this Conductor recorded. */
export const describeCertificate = (
  pem: string,
  generatedSha256: string | null,
): ProxyCertificate => {
  const certificate = parseCertificate(pem);
  const sha256 = certificate.fingerprint256;

  return {
    pem: certificate.toString(),
    sha256,
    subject: certificate.subject.replaceAll('\n', ', '),
    names: alternativeNames(certificate),
    notBefore: new Date(certificate.validFrom).toISOString(),
    notAfter: new Date(certificate.validTo).toISOString(),
    sharedKitKey: hasSharedKitKey(certificate),
    generated: generatedSha256 !== null && generatedSha256 === sha256,
  };
};
