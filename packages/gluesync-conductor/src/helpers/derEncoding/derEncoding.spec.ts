import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ipAddressBytes,
  objectIdentifier,
  octetString,
  time,
  unsignedInteger,
} from './derEncoding';

const hex = (bytes: Readonly<Buffer>): string => bytes.toString('hex');

describe('derEncoding', () => {
  it('encodes object identifiers with arcs above 127', () => {
    assert.equal(
      hex(objectIdentifier('1.2.840.10045.4.3.2')),
      '06082a8648ce3d040302',
    );
    assert.equal(hex(objectIdentifier('2.5.29.17')), '0603551d11');
  });

  it('keeps integers minimal and positive', () => {
    assert.equal(hex(unsignedInteger(Buffer.from([0, 0, 0x7f]))), '02017f');
    assert.equal(hex(unsignedInteger(Buffer.from([0x80]))), '02020080');
    assert.equal(hex(unsignedInteger(Buffer.from([0, 0]))), '020100');
  });

  it('encodes long lengths on as few bytes as they need', () => {
    assert.equal(hex(octetString(Buffer.alloc(0x7f)).subarray(0, 2)), '047f');
    assert.equal(hex(octetString(Buffer.alloc(0x80)).subarray(0, 3)), '048180');
    assert.equal(
      hex(octetString(Buffer.alloc(0x1234)).subarray(0, 4)),
      '04821234',
    );
  });

  it('uses UTCTime up to 2049 and GeneralizedTime from 2050', () => {
    assert.equal(
      time(new Date('2029-03-31T09:05:07.900Z')).toString('latin1'),
      '\x17\x0d290331090507Z',
    );
    assert.equal(
      time(new Date('2050-01-01T00:00:00Z')).toString('latin1'),
      '\x18\x0f20500101000000Z',
    );
  });

  it('gives the bytes of IPv4 and IPv6 addresses', () => {
    assert.equal(hex(ipAddressBytes('10.0.0.7')), '0a000007');
    assert.equal(
      hex(ipAddressBytes('::1')),
      '00000000000000000000000000000001',
    );
    assert.equal(
      hex(ipAddressBytes('2001:db8::7')),
      '20010db8000000000000000000000007',
    );
    assert.equal(
      hex(ipAddressBytes('fe80::')),
      'fe800000000000000000000000000000',
    );
    assert.equal(
      hex(ipAddressBytes('::ffff:10.0.0.7')),
      '00000000000000000000ffff0a000007',
    );
  });
});
