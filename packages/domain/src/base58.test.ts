import { describe, expect, it } from 'vitest';

import { decodeBase58, decodeBase58Bytes, encodeBase58 } from './base58.js';
import { base64ToBytes, bytesToBase64, bytesToHex, hexToBytes } from './bytes.js';

describe('browser-safe byte codecs', () => {
  it('round-trips base58 including leading zero bytes', () => {
    const bytes = new Uint8Array([0, 0, 1, 2, 3, 254, 255]);
    expect(decodeBase58(encodeBase58(bytes))).toEqual(bytes);
    expect(encodeBase58(new Uint8Array(32))).toBe('11111111111111111111111111111111');
  });

  it('rejects invalid base58 and incorrect decoded widths', () => {
    expect(() => decodeBase58('0OIl')).toThrow('Invalid base58 character');
    expect(() => decodeBase58Bytes('1111', 32)).toThrow('Expected 32 decoded bytes');
  });

  it('round-trips hex and canonical base64 without Buffer', () => {
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    expect(hexToBytes(bytesToHex(bytes))).toEqual(bytes);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
    expect(bytesToBase64(new Uint8Array([0xff]))).toBe('/w==');
  });

  it.each(['A===', 'AA=A', 'AB==', '_w==', 'A A='])(
    'rejects malformed or non-canonical base64 %j',
    (value) => expect(() => base64ToBytes(value)).toThrow(),
  );
});
