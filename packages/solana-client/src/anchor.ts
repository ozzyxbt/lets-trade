import { bytesEqual } from '@desk/domain';

import { SolanaClientError } from './errors.js';

const DISCRIMINATOR_LENGTH = 8;

export const SETTLEMENT_INSTRUCTION_DISCRIMINATORS = {
  initializeConfig: Uint8Array.of(208, 127, 21, 1, 194, 190, 196, 70),
  setPause: Uint8Array.of(63, 32, 154, 2, 56, 103, 79, 45),
  upsertAllowlist: Uint8Array.of(20, 119, 196, 178, 84, 216, 79, 213),
  initMakerState: Uint8Array.of(117, 129, 8, 114, 181, 151, 22, 37),
  advanceMinNonce: Uint8Array.of(67, 92, 58, 49, 192, 111, 97, 17),
  cancelOffer: Uint8Array.of(92, 203, 223, 40, 92, 89, 53, 119),
  fillOffer: Uint8Array.of(83, 15, 200, 85, 160, 80, 164, 61),
} as const;

export type SettlementInstructionName = keyof typeof SETTLEMENT_INSTRUCTION_DISCRIMINATORS;

export function hasInstructionDiscriminator(data: Uint8Array, discriminator: Uint8Array): boolean {
  return (
    data.length >= DISCRIMINATOR_LENGTH &&
    discriminator.length === DISCRIMINATOR_LENGTH &&
    bytesEqual(data.subarray(0, DISCRIMINATOR_LENGTH), discriminator)
  );
}

export class BorshWriter {
  readonly #parts: Uint8Array[] = [];

  public writeBytes(bytes: Uint8Array): this {
    const owned = new Uint8Array(bytes.length);
    owned.set(bytes);
    this.#parts.push(owned);
    return this;
  }

  public writeBool(value: boolean): this {
    return this.writeU8(value ? 1 : 0);
  }

  public writeU8(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) {
      throw new SolanaClientError('INTENT_MISMATCH', 'Value does not fit in u8.');
    }
    return this.writeBytes(Uint8Array.of(value));
  }

  public writeU16(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
      throw new SolanaClientError('INTENT_MISMATCH', 'Value does not fit in u16.');
    }
    return this.writeBytes(Uint8Array.of(value & 0xff, value >>> 8));
  }

  public writeU32(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
      throw new SolanaClientError('INTENT_MISMATCH', 'Value does not fit in u32.');
    }
    return this.writeBytes(
      Uint8Array.of(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24),
    );
  }

  public writeU64(value: bigint): this {
    if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
      throw new SolanaClientError('INVALID_AMOUNT', 'Value does not fit in u64.');
    }
    const bytes = new Uint8Array(8);
    let remainder = value;
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Number(remainder & 0xffn);
      remainder >>= 8n;
    }
    return this.writeBytes(bytes);
  }

  public writeVec(bytes: Uint8Array): this {
    return this.writeU32(bytes.length).writeBytes(bytes);
  }

  public finish(): Uint8Array {
    const length = this.#parts.reduce((sum, part) => sum + part.length, 0);
    const output = new Uint8Array(length);
    let offset = 0;
    for (const part of this.#parts) {
      output.set(part, offset);
      offset += part.length;
    }
    return output;
  }
}

export class BorshReader {
  readonly #data: Uint8Array;
  #offset = 0;

  public constructor(data: Uint8Array) {
    this.#data = data;
  }

  public readBytes(length: number, field: string): Uint8Array {
    if (!Number.isInteger(length) || length < 0 || this.#offset + length > this.#data.length) {
      throw new SolanaClientError('INTENT_MISMATCH', `Truncated instruction data at ${field}.`);
    }
    const bytes = this.#data.slice(this.#offset, this.#offset + length);
    this.#offset += length;
    return bytes;
  }

  public readU32(field: string): number {
    const bytes = this.readBytes(4, field);
    return (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>> 0;
  }

  public readVec(field: string): Uint8Array {
    return this.readBytes(this.readU32(`${field} length`), field);
  }

  public assertFinished(): void {
    if (this.#offset !== this.#data.length) {
      throw new SolanaClientError('INTENT_MISMATCH', 'Instruction data has trailing bytes.');
    }
  }
}
