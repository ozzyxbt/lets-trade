import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { bytesToHex, hexToBytes } from './bytes.js';
import {
  CanonicalOfferCodecError,
  decodeCanonicalOffer,
  decodeCanonicalOfferBase64,
  encodeCanonicalOffer,
  encodeCanonicalOfferBase64,
  encodeOfferEnvelope,
  hashCanonicalOfferHex,
} from './canonical-offer.js';
import { OfferEnvelopeJsonSchema, type CanonicalOfferInput } from './schemas.js';

const ADDRESS = [
  '11111111111111111111111111111111',
  '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
  '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
  'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8',
  'GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq',
  'LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfcY',
  'QWmroo4YnnMqYW3cnxWkFdaTxGD3P7vMSzwMHGbUzwF',
  'US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx',
  'YMN9Qj5jPNp7j14VPcML1B6xGgcPWVZUGLFU3Mnyfaf',
  'cGfHiC6Kgg3FpFZvgwGcswsCRtp4aBP2fzuXRQPizuN',
] as const;

function offerWithTwoNfts(): CanonicalOfferInput {
  return {
    version: 1,
    chain: 'solana',
    clusterGenesisHash: ADDRESS[1],
    programId: ADDRESS[2],
    maker: ADDRESS[3],
    taker: null,
    get: [{ type: 'nft', mint: ADDRESS[4], tokenProgram: ADDRESS[5], amount: '1' }],
    give: [
      { type: 'nft', mint: ADDRESS[9], tokenProgram: ADDRESS[5], amount: '1' },
      { type: 'nft', mint: ADDRESS[6], tokenProgram: ADDRESS[5], amount: '1' },
    ],
    expiryUnix: '72623859790382856',
    nonce: '1230066625199609624',
    salt: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
  };
}

type GoldenVectorFile = {
  readonly format: string;
  readonly vectors: readonly {
    readonly name: string;
    readonly envelope: unknown;
    readonly canonicalHex: string;
    readonly canonicalBase64: string;
    readonly offerHashHex: string;
  }[];
};

const goldenVectors = JSON.parse(
  readFileSync(new URL('../test-vectors/canonical-offers.v1.json', import.meta.url), 'utf8'),
) as GoldenVectorFile;

describe('canonical offer V1 codec', () => {
  it('matches stable byte-for-byte and SHA-256 golden vectors', async () => {
    expect(goldenVectors.format).toBe('desk-canonical-offer-v1');
    for (const vector of goldenVectors.vectors) {
      const envelope = OfferEnvelopeJsonSchema.parse(vector.envelope);
      const encoded = encodeOfferEnvelope(envelope);
      expect(bytesToHex(encoded), vector.name).toBe(vector.canonicalHex);
      expect(encodeCanonicalOfferBase64(envelope.canonical), vector.name).toBe(
        vector.canonicalBase64,
      );
      expect(await hashCanonicalOfferHex(envelope.canonical), vector.name).toBe(
        vector.offerHashHex,
      );
      expect(decodeCanonicalOffer(encoded), vector.name).toEqual(
        decodeCanonicalOfferBase64(vector.canonicalBase64),
      );
      expect(bytesToHex(encodeCanonicalOffer(decodeCanonicalOffer(encoded))), vector.name).toBe(
        vector.canonicalHex,
      );
    }
  });

  it('sorts give NFTs by decoded mint bytes without mutating UI order', () => {
    const offer = offerWithTwoNfts();
    const firstInputMint = offer.give[0]!.mint;
    const bytes = encodeCanonicalOffer(offer);
    const decoded = decodeCanonicalOffer(bytes);

    expect(offer.give[0]!.mint).toBe(firstInputMint);
    expect(decoded.give.map(({ mint }) => mint)).toEqual([ADDRESS[6], ADDRESS[9]]);
    expect(encodeCanonicalOffer({ ...offer, give: [...offer.give].reverse() })).toEqual(bytes);
  });

  it('writes every integer width little-endian', () => {
    const offer = {
      ...offerWithTwoNfts(),
      give: [{ type: 'spl_token', mint: ADDRESS[6], amountBaseUnits: '72623859790382856' }],
    } as const;
    const bytes = encodeCanonicalOffer(offer);

    expect(Array.from(bytes.slice(10, 12))).toEqual([1, 0]);
    expect(Array.from(bytes.slice(173, 175))).toEqual([0, 0]);
    expect(bytes[175]).toBe(1);
    expect(Array.from(bytes.slice(208, 216))).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    expect(Array.from(bytes.slice(216, 224))).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    expect(Array.from(bytes.slice(224, 232))).toEqual([24, 23, 22, 21, 20, 19, 18, 17]);
  });

  it('round-trips signed i64 expiry and maximum u64 values', () => {
    const offer = {
      ...offerWithTwoNfts(),
      expiryUnix: -1n,
      nonce: 18_446_744_073_709_551_615n,
    };
    expect(decodeCanonicalOffer(encodeCanonicalOffer(offer))).toMatchObject({
      expiryUnix: '-1',
      nonce: '18446744073709551615',
    });
  });

  it('rejects malformed domain, version, flags, truncation, and trailing bytes', () => {
    const encoded = encodeCanonicalOffer(offerWithTwoNfts());
    const mutations = [
      (() => {
        const value = encoded.slice();
        value[0] = value[0]! ^ 0xff;
        return value;
      })(),
      (() => {
        const value = encoded.slice();
        value[10] = 2;
        return value;
      })(),
      (() => {
        const value = encoded.slice();
        value[108] = 2;
        return value;
      })(),
      encoded.slice(0, -1),
      (() => {
        const value = new Uint8Array(encoded.length + 1);
        value.set(encoded);
        return value;
      })(),
    ];
    for (const malformed of mutations) {
      expect(() => decodeCanonicalOffer(malformed)).toThrow();
    }
  });

  it('rejects a wire payload whose give NFT blocks are not sorted', () => {
    const encoded = encodeCanonicalOffer(offerWithTwoNfts());
    const firstNftOffset = 175;
    const nftBlockLength = 64;
    const first = encoded.slice(firstNftOffset, firstNftOffset + nftBlockLength);
    const second = encoded.slice(
      firstNftOffset + nftBlockLength,
      firstNftOffset + nftBlockLength * 2,
    );
    encoded.set(second, firstNftOffset);
    encoded.set(first, firstNftOffset + nftBlockLength);

    expect(() => decodeCanonicalOffer(encoded)).toThrow(CanonicalOfferCodecError);
  });

  it('excludes the Unicode note from bytes and hash', async () => {
    const vector = goldenVectors.vectors.find(({ name }) => name === 'many_nfts_with_usdc');
    expect(vector).toBeDefined();
    const first = OfferEnvelopeJsonSchema.parse(vector!.envelope);
    const second = OfferEnvelopeJsonSchema.parse({
      ...first,
      presentation: { ...first.presentation, note: '別の提案 🧊' },
    });

    expect(encodeOfferEnvelope(first)).toEqual(encodeOfferEnvelope(second));
    expect(await hashCanonicalOfferHex(first.canonical)).toBe(
      await hashCanonicalOfferHex(second.canonical),
    );
  });

  it('rejects invalid bytes represented by a golden-vector-shaped hex string', () => {
    const bytes = hexToBytes(goldenVectors.vectors[0]!.canonicalHex);
    bytes[108] = 255;
    expect(() => decodeCanonicalOffer(bytes)).toThrow('taker presence');
  });
});
