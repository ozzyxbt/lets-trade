import { createHash } from 'node:crypto';

import { PublicKey } from '@solana/web3.js';

export class DecodeError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'DecodeError';
  }
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function anchorDiscriminator(name: string): Uint8Array {
  return createHash('sha256').update(`account:${name}`, 'utf8').digest().subarray(0, 8);
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  const digits = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let index = 0; index < digits.length; index += 1) {
      const value = digits[index]! * 256 + carry;
      digits[index] = value % 58;
      carry = Math.floor(value / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let leadingZeroes = 0;
  while (leadingZeroes < bytes.length && bytes[leadingZeroes] === 0) leadingZeroes += 1;
  let result = '1'.repeat(leadingZeroes);
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    if (index === 0 && digits[index] === 0 && leadingZeroes === bytes.length) continue;
    result += BASE58_ALPHABET[digits[index]!]!;
  }
  return result;
}

export class ByteReader {
  readonly #bytes: Uint8Array;
  readonly #label: string;
  #offset = 0;

  public constructor(bytes: Uint8Array, label: string) {
    this.#bytes = bytes;
    this.#label = label;
  }

  public get remaining(): number {
    return this.#bytes.length - this.#offset;
  }

  public bytes(length: number, field: string): Uint8Array {
    if (!Number.isInteger(length) || length < 0 || this.#offset + length > this.#bytes.length) {
      throw new DecodeError(`${this.#label}.${field} is truncated`);
    }
    const value = this.#bytes.slice(this.#offset, this.#offset + length);
    this.#offset += length;
    return value;
  }

  public u8(field: string): number {
    return this.bytes(1, field)[0]!;
  }

  public bool(field: string): boolean {
    const value = this.u8(field);
    if (value !== 0 && value !== 1) throw new DecodeError(`${this.#label}.${field} is not a bool`);
    return value === 1;
  }

  public u16(field: string): number {
    const value = this.bytes(2, field);
    return value[0]! | (value[1]! << 8);
  }

  public u32(field: string): number {
    const value = this.bytes(4, field);
    return new DataView(value.buffer, value.byteOffset, 4).getUint32(0, true);
  }

  public u64(field: string): bigint {
    const value = this.bytes(8, field);
    return new DataView(value.buffer, value.byteOffset, 8).getBigUint64(0, true);
  }

  public pubkey(field: string): string {
    return new PublicKey(this.bytes(32, field)).toBase58();
  }

  public assertDone(): void {
    if (this.remaining !== 0) throw new DecodeError(`${this.#label} has trailing bytes`);
  }
}
