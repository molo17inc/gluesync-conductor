import assert from 'node:assert/strict';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { describe, it } from 'node:test';

import KIT_CERTIFICATE_PEM from '../../testing/kitCertificateFixture';
import {
  MAX_HOSTS,
  describeCertificate,
  generateProxyCertificate,
  hasSharedKitKey,
  parseCertificate,
  validateHosts,
} from './proxyCertificateMaterial';

const KIT_SHA256 =
  'A7:65:E0:0F:D6:BB:12:BD:C7:05:09:CD:48:70:D8:99:8C:75:43:7D:B2:5E:34:C5:DF:5B:42:98:06:76:E2:47';
const DAY_MS = 24 * 60 * 60_000;

describe('validateHosts', () => {
  it('accepts DNS names and IP addresses, lower-cased and without duplicates', () => {
    assert.deepEqual(
      validateHosts([
        'Site-A.Example.com',
        '10.0.0.7',
        '[::1]',
        'site-a.example.com',
      ]),
      { valid: true, hosts: ['site-a.example.com', '10.0.0.7', '::1'] },
    );
  });

  it('lists every host that is not one', () => {
    const check = validateHosts([
      '*.example.com',
      'ok.example.com',
      'https://x.example.com',
      '999.1.1.1',
      'a'.repeat(64),
      42,
    ]);

    assert.equal(check.valid, false);
    assert.deepEqual(
      !check.valid && check.problems.map(problem => problem.split(':')[0]),
      ['hosts[0]', 'hosts[2]', 'hosts[3]', 'hosts[4]', 'hosts[5]'],
    );
  });

  it('refuses an address a peer cannot connect to', () => {
    const check = validateHosts([
      'fe80::1%eth0',
      '0.0.0.0',
      '::',
      '1.2.3',
      '10.0.0.5',
    ]);

    assert.equal(check.valid, false);
    assert.deepEqual(
      !check.valid && check.problems.map(problem => problem.split(':')[0]),
      ['hosts[0]', 'hosts[1]', 'hosts[2]', 'hosts[3]'],
    );
  });

  it('refuses no host, and more than the maximum', () => {
    assert.equal(validateHosts([]).valid, false);
    assert.equal(validateHosts('a.example.com').valid, false);
    assert.equal(
      validateHosts(
        Array.from(
          { length: MAX_HOSTS + 1 },
          (_, index) => `h${index}.example.com`,
        ),
      ).valid,
      false,
    );
  });
});

describe('generateProxyCertificate', () => {
  it('makes a P-256 server certificate naming every host, for 825 days', () => {
    const now = new Date('2026-12-17T10:00:00Z');
    const { certificatePem, keyPem } = generateProxyCertificate(
      ['site-a.example.com', '10.0.0.7', '2001:db8::7'],
      now,
    );
    const certificate = new X509Certificate(certificatePem);
    const key = createPrivateKey(keyPem);

    assert.equal(certificate.subject, 'CN=site-a.example.com');
    assert.equal(
      certificate.subjectAltName,
      'DNS:site-a.example.com, IP Address:10.0.0.7, IP Address:2001:DB8:0:0:0:0:0:7',
    );
    assert.equal(certificate.checkIP('2001:db8::7'), '2001:db8::7');
    assert.equal(certificate.ca, false);
    assert.equal(
      certificate.checkHost('site-a.example.com'),
      'site-a.example.com',
    );
    assert.equal(certificate.checkIP('10.0.0.7'), '10.0.0.7');
    assert.equal(certificate.checkHost('other.example.com'), undefined);
    assert.deepEqual(certificate.keyUsage, ['1.3.6.1.5.5.7.3.1']);
    assert.equal(certificate.verify(certificate.publicKey), true);
    assert.equal(certificate.checkPrivateKey(key), true);
    assert.equal(key.asymmetricKeyDetails?.namedCurve, 'prime256v1');
    assert.match(keyPem, /^-----BEGIN PRIVATE KEY-----\n/);
    assert.equal(
      new Date(certificate.validTo).getTime() -
        new Date(certificate.validFrom).getTime(),
      825 * DAY_MS,
    );
    assert.ok(new Date(certificate.validFrom).getTime() < now.getTime());
  });

  it('never makes the same key twice', () => {
    const first = generateProxyCertificate(['a.example.com']);
    const second = generateProxyCertificate(['a.example.com']);

    assert.notEqual(first.keyPem, second.keyPem);
    assert.notEqual(
      new X509Certificate(first.certificatePem).serialNumber,
      new X509Certificate(second.certificatePem).serialNumber,
    );
  });
});

describe('describeCertificate', () => {
  it('tells the certificate of the kits by its key', () => {
    const kit = describeCertificate(KIT_CERTIFICATE_PEM, null);

    assert.equal(kit.sha256, KIT_SHA256);
    assert.equal(kit.sharedKitKey, true);
    assert.equal(kit.generated, false);
    assert.deepEqual(kit.names, []);
    assert.match(kit.subject, /CN=gluesync\.com/);
  });

  it('marks the certificate whose fingerprint was recorded as generated', () => {
    const { certificatePem } = generateProxyCertificate(['a.example.com']);
    const { sha256 } = describeCertificate(certificatePem, null);
    const described = describeCertificate(certificatePem, sha256);

    assert.equal(described.generated, true);
    assert.equal(described.sharedKitKey, false);
    assert.deepEqual(described.names, ['a.example.com']);
    assert.equal(hasSharedKitKey(parseCertificate(certificatePem)), false);
  });

  it('reads the leaf of a chain, and refuses a file with no certificate', () => {
    const { certificatePem } = generateProxyCertificate(['a.example.com']);

    assert.equal(
      describeCertificate(`${certificatePem}${KIT_CERTIFICATE_PEM}`, null)
        .sharedKitKey,
      false,
    );
    assert.throws(
      () => parseCertificate('not a certificate'),
      /no PEM certificate/,
    );
  });
});
