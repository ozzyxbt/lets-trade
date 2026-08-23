import { decodeBase58Bytes, encodeBase58 } from './base58.js';
import {
  base64ToBytes,
  bytesEqual,
  bytesToBase64,
  bytesToHex,
  compareBytes,
  hexToBytes,
} from './bytes.js';
import { I64_MAX, I64_MIN, U64_MAX } from './integers.js';
import {
  CANONICAL_OFFER_SCHEMA_VERSION,
  CanonicalOfferSchema,
  OfferEnvelopeJsonSchema,
  type CanonicalNftLeg,
  type CanonicalOffer,
  type CanonicalOfferInput,
  type CanonicalUsdcLeg,
  type OfferEnvelopeJson,
} from './schemas.js';

export const CANONICAL_OFFER_DOMAIN_TAG = 'DESK_OFFER' as const;

const DOMAIN_TAG_BYTES = new Uint8Array([
  0x44, 0x45, 0x53, 0x4b, 0x5f, 0x4f, 0x46, 0x46, 0x45, 0x52,
]);
const ADDRESS_LENGTH = 32;
const U16_LENGTH = 2;
const U64_LENGTH = 8;

export class CanonicalOfferCodecError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'CanonicalOfferCodecError';
  }
}

class Writer {
  readonly #bytes: Uint8Array;
  #offset = 0;

  public constructor(length: number) {
    this.#bytes = new Uint8Array(length);
  }

  public writeBytes(value: Uint8Array): void {
    if (this.#offset + value.length > this.#bytes.length) {
      throw new CanonicalOfferCodecError('Canonical writer overflow');
    }
    this.#bytes.set(value, this.#offset);
    this.#offset += value.length;
  }

  public writeU8(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) {
      throw new CanonicalOfferCodecError('u8 value is out of range');
    }
    this.#bytes[this.#offset++] = value;
  }

  public writeU16(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
      throw new CanonicalOfferCodecError('u16 value is out of range');
    }
    this.#bytes[this.#offset++] = value & 0xff;
    this.#bytes[this.#offset++] = value >>> 8;
  }

  public writeU64(value: bigint): void {
    if (value < 0n || value > U64_MAX) {
      throw new CanonicalOfferCodecError('u64 value is out of range');
    }
    this.writeUnsigned64Bits(value);
  }

  public writeI64(value: bigint): void {
    if (value < I64_MIN || value > I64_MAX) {
      throw new CanonicalOfferCodecError('i64 value is out of range');
    }
    this.writeUnsigned64Bits(value < 0n ? value + (1n << 64n) : value);
  }

  private writeUnsigned64Bits(value: bigint): void {
    for (let index = 0; index < U64_LENGTH; index += 1) {
      this.#bytes[this.#offset++] = Number(value & 0xffn);
      value >>= 8n;
    }
  }

  public finish(): Uint8Array {
    if (this.#offset !== this.#bytes.length) {
      throw new CanonicalOfferCodecError(
        `Canonical writer underflow: wrote ${this.#offset} of ${this.#bytes.length} bytes`,
      );
    }
    return this.#bytes;
  }
}

class Reader {
  readonly #bytes: Uint8Array;
  #offset = 0;

  public constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  public readBytes(length: number, field: string): Uint8Array {
    if (this.#offset + length > this.#bytes.length) {
      throw new CanonicalOfferCodecError(`Truncated canonical offer at ${field}`);
    }
    const value = this.#bytes.slice(this.#offset, this.#offset + length);
    this.#offset += length;
    return value;
  }

  public readU8(field: string): number {
    return this.readBytes(1, field)[0]!;
  }

  public readFlag(field: string): boolean {
    const value = this.readU8(field);
    if (value !== 0 && value !== 1) {
      throw new CanonicalOfferCodecError(`${field} must be encoded as 0 or 1`);
    }
    return value === 1;
  }

  public readU16(field: string): number {
    const bytes = this.readBytes(U16_LENGTH, field);
    return bytes[0]! | (bytes[1]! << 8);
  }

  public readU64(field: string): bigint {
    return this.readUnsigned64Bits(field);
  }

  public readI64(field: string): bigint {
    const unsigned = this.readUnsigned64Bits(field);
    return unsigned >= 1n << 63n ? unsigned - (1n << 64n) : unsigned;
  }

  private readUnsigned64Bits(field: string): bigint {
    const bytes = this.readBytes(U64_LENGTH, field);
    let value = 0n;
    for (let index = bytes.length - 1; index >= 0; index -= 1) {
      value = (value << 8n) | BigInt(bytes[index]!);
    }
    return value;
  }

  public assertFinished(): void {
    if (this.#offset !== this.#bytes.length) {
      throw new CanonicalOfferCodecError(
        `Canonical offer has ${this.#bytes.length - this.#offset} trailing byte(s)`,
      );
    }
  }
}

type EncodedNft = {
  readonly leg: CanonicalNftLeg;
  readonly mintBytes: Uint8Array;
};

function splitAndSortGive(offer: CanonicalOffer): {
  nfts: EncodedNft[];
  usdc: CanonicalUsdcLeg | undefined;
} {
  const nfts: EncodedNft[] = [];
  let usdc: CanonicalUsdcLeg | undefined;

  for (const leg of offer.give) {
    if (leg.type === 'nft') {
      nfts.push({ leg, mintBytes: decodeBase58Bytes(leg.mint, ADDRESS_LENGTH) });
    } else {
      usdc = leg;
    }
  }
  nfts.sort((left, right) => compareBytes(left.mintBytes, right.mintBytes));
  return { nfts, usdc };
}

export function canonicalOfferByteLength(input: CanonicalOfferInput): number {
  const offer = CanonicalOfferSchema.parse(input);
  const { nfts, usdc } = splitAndSortGive(offer);
  return (
    DOMAIN_TAG_BYTES.length +
    U16_LENGTH +
    ADDRESS_LENGTH * 3 +
    1 +
    (offer.taker === null ? 0 : ADDRESS_LENGTH) +
    ADDRESS_LENGTH * 2 +
    U16_LENGTH +
    nfts.length * ADDRESS_LENGTH * 2 +
    1 +
    (usdc === undefined ? 0 : ADDRESS_LENGTH + U64_LENGTH) +
    U64_LENGTH +
    U64_LENGTH +
    ADDRESS_LENGTH
  );
}

/**
 * Encodes V1 exactly as the protocol's fixed manual little-endian layout.
 * Give NFTs are sorted by their decoded 32-byte mint, without mutating input.
 */
export function encodeCanonicalOffer(input: CanonicalOfferInput): Uint8Array {
  const offer = CanonicalOfferSchema.parse(input);
  const { nfts, usdc } = splitAndSortGive(offer);
  const writer = new Writer(canonicalOfferByteLength(offer));

  writer.writeBytes(DOMAIN_TAG_BYTES);
  writer.writeU16(CANONICAL_OFFER_SCHEMA_VERSION);
  writer.writeBytes(decodeBase58Bytes(offer.clusterGenesisHash, ADDRESS_LENGTH));
  writer.writeBytes(decodeBase58Bytes(offer.programId, ADDRESS_LENGTH));
  writer.writeBytes(decodeBase58Bytes(offer.maker, ADDRESS_LENGTH));
  writer.writeU8(offer.taker === null ? 0 : 1);
  if (offer.taker !== null) {
    writer.writeBytes(decodeBase58Bytes(offer.taker, ADDRESS_LENGTH));
  }

  const getLeg = offer.get[0];
  writer.writeBytes(decodeBase58Bytes(getLeg.mint, ADDRESS_LENGTH));
  writer.writeBytes(decodeBase58Bytes(getLeg.tokenProgram, ADDRESS_LENGTH));

  writer.writeU16(nfts.length);
  for (const nft of nfts) {
    writer.writeBytes(nft.mintBytes);
    writer.writeBytes(decodeBase58Bytes(nft.leg.tokenProgram, ADDRESS_LENGTH));
  }

  writer.writeU8(usdc === undefined ? 0 : 1);
  if (usdc !== undefined) {
    writer.writeBytes(decodeBase58Bytes(usdc.mint, ADDRESS_LENGTH));
    writer.writeU64(BigInt(usdc.amountBaseUnits));
  }

  writer.writeI64(BigInt(offer.expiryUnix));
  writer.writeU64(BigInt(offer.nonce));
  writer.writeBytes(hexToBytes(offer.salt));
  return writer.finish();
}

/** The presentation object (including note) is intentionally not encoded. */
export function encodeOfferEnvelope(input: OfferEnvelopeJson): Uint8Array {
  const envelope = OfferEnvelopeJsonSchema.parse(input);
  return encodeCanonicalOffer(envelope.canonical);
}

/**
 * Strictly decodes canonical V1. Unsorted give NFTs, non-boolean presence
 * bytes, unsupported versions, invalid invariants, and trailing bytes fail.
 */
export function decodeCanonicalOffer(bytes: Uint8Array): CanonicalOffer {
  if (!(bytes instanceof Uint8Array)) {
    throw new CanonicalOfferCodecError('Canonical bytes must be a Uint8Array');
  }
  const reader = new Reader(bytes);

  const domainTag = reader.readBytes(DOMAIN_TAG_BYTES.length, 'domain tag');
  if (!bytesEqual(domainTag, DOMAIN_TAG_BYTES)) {
    throw new CanonicalOfferCodecError('Invalid canonical offer domain tag');
  }

  const version = reader.readU16('schema version');
  if (version !== CANONICAL_OFFER_SCHEMA_VERSION) {
    throw new CanonicalOfferCodecError(`Unsupported canonical offer version: ${version}`);
  }

  const clusterGenesisHash = encodeBase58(reader.readBytes(ADDRESS_LENGTH, 'cluster genesis hash'));
  const programId = encodeBase58(reader.readBytes(ADDRESS_LENGTH, 'program id'));
  const maker = encodeBase58(reader.readBytes(ADDRESS_LENGTH, 'maker'));
  const taker = reader.readFlag('taker presence')
    ? encodeBase58(reader.readBytes(ADDRESS_LENGTH, 'taker'))
    : null;
  const getMint = encodeBase58(reader.readBytes(ADDRESS_LENGTH, 'get mint'));
  const getTokenProgram = encodeBase58(reader.readBytes(ADDRESS_LENGTH, 'get token program'));

  const giveNftCount = reader.readU16('give NFT count');
  const give: Array<CanonicalNftLeg | CanonicalUsdcLeg> = [];
  let previousMintBytes: Uint8Array | undefined;
  for (let index = 0; index < giveNftCount; index += 1) {
    const mintBytes = reader.readBytes(ADDRESS_LENGTH, `give NFT ${index} mint`);
    if (previousMintBytes !== undefined && compareBytes(previousMintBytes, mintBytes) >= 0) {
      throw new CanonicalOfferCodecError('Give NFTs are not in strictly ascending mint-byte order');
    }
    previousMintBytes = mintBytes;
    give.push({
      type: 'nft',
      mint: encodeBase58(mintBytes),
      tokenProgram: encodeBase58(
        reader.readBytes(ADDRESS_LENGTH, `give NFT ${index} token program`),
      ),
      amount: '1',
    });
  }

  if (reader.readFlag('USDC presence')) {
    give.push({
      type: 'spl_token',
      mint: encodeBase58(reader.readBytes(ADDRESS_LENGTH, 'USDC mint')),
      amountBaseUnits: reader.readU64('USDC amount').toString(),
    });
  }

  const expiryUnix = reader.readI64('expiry unix').toString();
  const nonce = reader.readU64('nonce').toString();
  const salt = bytesToHex(reader.readBytes(ADDRESS_LENGTH, 'salt'));
  reader.assertFinished();

  const offer = CanonicalOfferSchema.parse({
    version,
    chain: 'solana',
    clusterGenesisHash,
    programId,
    maker,
    taker,
    get: [
      {
        type: 'nft',
        mint: getMint,
        tokenProgram: getTokenProgram,
        amount: '1',
      },
    ],
    give,
    expiryUnix,
    nonce,
    salt,
  });

  const reencoded = encodeCanonicalOffer(offer);
  if (!bytesEqual(reencoded, bytes)) {
    throw new CanonicalOfferCodecError('Canonical decode/re-encode mismatch');
  }
  return offer;
}

export function encodeCanonicalOfferBase64(input: CanonicalOfferInput): string {
  return bytesToBase64(encodeCanonicalOffer(input));
}

export function decodeCanonicalOfferBase64(value: string): CanonicalOffer {
  return decodeCanonicalOffer(base64ToBytes(value));
}

/** Uses the browser Web Crypto API; there is no Node-only crypto dependency. */
export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) {
    throw new Error('Web Crypto SubtleCrypto is required for SHA-256');
  }
  const ownedBytes = new Uint8Array(bytes.length);
  ownedBytes.set(bytes);
  const digest = await subtle.digest('SHA-256', ownedBytes.buffer);
  return new Uint8Array(digest);
}

export async function hashCanonicalOffer(input: CanonicalOfferInput): Promise<Uint8Array> {
  return sha256(encodeCanonicalOffer(input));
}

export async function hashCanonicalOfferHex(input: CanonicalOfferInput): Promise<string> {
  return bytesToHex(await hashCanonicalOffer(input));
}
