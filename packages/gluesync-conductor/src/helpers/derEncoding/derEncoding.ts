/* eslint-disable no-bitwise -- DER is a binary encoding: its tags, lengths and bytes are bit fields */
import { isIPv4 } from 'node:net';

/**
 * The few DER (X.690) encodings a self-signed certificate needs. Node can sign and parse a
 * certificate but has no API to build one, and this is less code to review than a library.
 */

const TAG = {
  boolean: 0x01,
  integer: 0x02,
  bitString: 0x03,
  octetString: 0x04,
  objectIdentifier: 0x06,
  utf8String: 0x0c,
  sequence: 0x30,
  set: 0x31,
  utcTime: 0x17,
  generalizedTime: 0x18,
} as const;

const bigEndian = (value: number): ReadonlyArray<number> =>
  value < 0x100
    ? [value]
    : [...bigEndian(Math.floor(value / 0x100)), value & 0xff];

const lengthOf = (length: number): Buffer => {
  if (length < 0x80) {
    return Buffer.from([length]);
  }

  const bytes = bigEndian(length);

  return Buffer.from([0x80 | bytes.length, ...bytes]);
};

export const element = (tag: number, content: Readonly<Buffer>): Buffer =>
  Buffer.concat([Buffer.from([tag]), lengthOf(content.length), content]);

export const sequence = (items: ReadonlyArray<Buffer>): Buffer =>
  element(TAG.sequence, Buffer.concat(items));

export const set = (items: ReadonlyArray<Buffer>): Buffer =>
  element(TAG.set, Buffer.concat(items));

/** `[n] EXPLICIT`: a constructed context-specific tag around one element. */
export const explicit = (tagNumber: number, item: Readonly<Buffer>): Buffer =>
  element(0xa0 | tagNumber, item);

/** `[n] IMPLICIT` of a primitive type: the bytes under a context-specific tag. */
export const implicit = (
  tagNumber: number,
  content: Readonly<Buffer>,
): Buffer => element(0x80 | tagNumber, content);

export const boolean = (value: boolean): Buffer =>
  element(TAG.boolean, Buffer.from([value ? 0xff : 0x00]));

/** A non-negative integer given as its big-endian bytes, made minimal and positive. */
export const unsignedInteger = (bytes: Readonly<Buffer>): Buffer => {
  const first = bytes.findIndex(byte => byte !== 0);
  const trimmed = first < 0 ? Buffer.from([0]) : bytes.subarray(first);

  return element(
    TAG.integer,
    trimmed[0] & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed,
  );
};

export const smallInteger = (value: number): Buffer =>
  unsignedInteger(Buffer.from([value]));

export const octetString = (content: Readonly<Buffer>): Buffer =>
  element(TAG.octetString, content);

/** A bit string whose bits fill whole bytes but the last `unusedBits`. */
export const bitString = (content: Readonly<Buffer>, unusedBits = 0): Buffer =>
  element(TAG.bitString, Buffer.concat([Buffer.from([unusedBits]), content]));

export const utf8String = (text: string): Buffer =>
  element(TAG.utf8String, Buffer.from(text, 'utf8'));

// Base 128, most significant group first, every byte but the last with its top bit set
const base128 = (arc: number, last = true): ReadonlyArray<number> => {
  const byte = (arc & 0x7f) | (last ? 0 : 0x80);

  return arc < 0x80
    ? [byte]
    : [...base128(Math.floor(arc / 0x80), false), byte];
};

export const objectIdentifier = (dotted: string): Buffer => {
  const [first, second, ...rest] = dotted.split('.').map(Number);

  return element(
    TAG.objectIdentifier,
    Buffer.from([40 * first + second, ...rest.flatMap(arc => base128(arc))]),
  );
};

const twoDigits = (value: number): string => String(value).padStart(2, '0');

/** UTCTime up to 2049, GeneralizedTime from 2050, as RFC 5280 requires; always UTC, whole seconds. */
export const time = (date: Readonly<Date>): Buffer => {
  const year = date.getUTCFullYear();
  const rest = [
    date.getUTCMonth() + 1,
    date.getUTCDate(),
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
  ]
    .map(twoDigits)
    .join('');

  return year < 2050
    ? element(TAG.utcTime, Buffer.from(`${twoDigits(year % 100)}${rest}Z`))
    : element(TAG.generalizedTime, Buffer.from(`${year}${rest}Z`));
};

const ipv4Bytes = (address: string): ReadonlyArray<number> =>
  address.split('.').map(Number);

const ipv6Groups = (part: string): ReadonlyArray<number> => {
  if (part === '') {
    return [];
  }

  return part.split(':').flatMap(group => {
    if (isIPv4(group)) {
      const [a, b, c, d] = ipv4Bytes(group);
      return [(a << 8) | b, (c << 8) | d];
    }

    return [parseInt(group, 16)];
  });
};

/** The 4 or 16 bytes of an IP address that `net.isIP` accepts (a zone index is not one). */
export const ipAddressBytes = (address: string): Buffer => {
  if (isIPv4(address)) {
    return Buffer.from(ipv4Bytes(address));
  }

  const [head, tail] = address.split('::');
  const headGroups = ipv6Groups(head);
  const tailGroups = tail === undefined ? [] : ipv6Groups(tail);
  const groups = [
    ...headGroups,
    ...Array.from<number>({
      length: 8 - headGroups.length - tailGroups.length,
    }).fill(0),
    ...tailGroups,
  ];

  return Buffer.from(groups.flatMap(group => [group >> 8, group & 0xff]));
};
