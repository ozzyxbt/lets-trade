import { describe, expect, it } from 'vitest';

import {
  CanonicalOfferJsonSchema,
  CanonicalOfferSchema,
  OfferEnvelopeJsonSchema,
  OfferNoteSchema,
} from './schemas.js';

const ADDRESS = {
  zero: '11111111111111111111111111111111',
  one: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
  two: '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
  three: 'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8',
  four: 'GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq',
  five: 'LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfcY',
  six: 'QWmroo4YnnMqYW3cnxWkFdaTxGD3P7vMSzwMHGbUzwF',
} as const;

function validOffer(): Record<string, unknown> {
  return {
    version: 1,
    chain: 'solana',
    clusterGenesisHash: ADDRESS.one,
    programId: ADDRESS.two,
    maker: ADDRESS.three,
    taker: null,
    get: [{ type: 'nft', mint: ADDRESS.four, tokenProgram: ADDRESS.five, amount: '1' }],
    give: [{ type: 'spl_token', mint: ADDRESS.six, amountBaseUnits: '1' }],
    expiryUnix: '2000000000',
    nonce: '0',
    salt: '00'.repeat(32),
  };
}

describe('canonical offer schemas', () => {
  it('allows the specified zero-NFT vector only with positive USDC', () => {
    expect(CanonicalOfferJsonSchema.parse(validOffer()).give).toHaveLength(1);

    const noGive = { ...validOffer(), give: [] };
    expect(CanonicalOfferJsonSchema.safeParse(noGive).success).toBe(false);

    const zeroUsdc = {
      ...validOffer(),
      give: [{ type: 'spl_token', mint: ADDRESS.six, amountBaseUnits: '0' }],
    };
    expect(CanonicalOfferJsonSchema.safeParse(zeroUsdc).success).toBe(false);
  });

  it('normalizes bigint u64/i64 inputs but rejects JS numbers', () => {
    const bigintOffer = {
      ...validOffer(),
      give: [{ type: 'spl_token', mint: ADDRESS.six, amountBaseUnits: 25n }],
      expiryUnix: 2_000_000_000n,
      nonce: 9n,
    };
    expect(CanonicalOfferSchema.parse(bigintOffer)).toMatchObject({
      give: [{ amountBaseUnits: '25' }],
      expiryUnix: '2000000000',
      nonce: '9',
    });

    expect(CanonicalOfferSchema.safeParse({ ...validOffer(), nonce: 9 }).success).toBe(false);
    expect(
      CanonicalOfferJsonSchema.safeParse({
        ...validOffer(),
        give: [{ type: 'spl_token', mint: ADDRESS.six, amountBaseUnits: 25n }],
      }).success,
    ).toBe(false);
  });

  it('requires exactly one get NFT with amount 1', () => {
    expect(CanonicalOfferJsonSchema.safeParse({ ...validOffer(), get: [] }).success).toBe(false);
    expect(
      CanonicalOfferJsonSchema.safeParse({
        ...validOffer(),
        get: [{ type: 'nft', mint: ADDRESS.four, tokenProgram: ADDRESS.five, amount: '2' }],
      }).success,
    ).toBe(false);
  });

  it('rejects duplicate and intersecting mints', () => {
    const duplicateGive = {
      ...validOffer(),
      give: [
        { type: 'nft', mint: ADDRESS.zero, tokenProgram: ADDRESS.five, amount: '1' },
        { type: 'nft', mint: ADDRESS.zero, tokenProgram: ADDRESS.five, amount: '1' },
      ],
    };
    expect(CanonicalOfferJsonSchema.safeParse(duplicateGive).success).toBe(false);

    const getGiveIntersection = {
      ...validOffer(),
      give: [{ type: 'nft', mint: ADDRESS.four, tokenProgram: ADDRESS.five, amount: '1' }],
    };
    expect(CanonicalOfferJsonSchema.safeParse(getGiveIntersection).success).toBe(false);
  });

  it('rejects more than one fungible leg and non-32-byte addresses', () => {
    const multipleUsdc = {
      ...validOffer(),
      give: [
        { type: 'spl_token', mint: ADDRESS.six, amountBaseUnits: '1' },
        { type: 'spl_token', mint: ADDRESS.zero, amountBaseUnits: '2' },
      ],
    };
    expect(CanonicalOfferJsonSchema.safeParse(multipleUsdc).success).toBe(false);
    expect(CanonicalOfferJsonSchema.safeParse({ ...validOffer(), maker: '1111' }).success).toBe(
      false,
    );
  });

  it('keeps the note in a separate strict presentation envelope', () => {
    expect(CanonicalOfferJsonSchema.safeParse({ ...validOffer(), note: '交換 🧊' }).success).toBe(
      false,
    );
    expect(
      OfferEnvelopeJsonSchema.parse({
        canonical: validOffer(),
        presentation: { note: '交換 प्रस्ताव 🧊' },
      }).presentation?.note,
    ).toBe('交換 प्रस्ताव 🧊');
  });

  it('counts Unicode code points and rejects malformed surrogate input', () => {
    expect(OfferNoteSchema.safeParse('🧊'.repeat(140)).success).toBe(true);
    expect(OfferNoteSchema.safeParse('🧊'.repeat(141)).success).toBe(false);
    expect(OfferNoteSchema.safeParse('\ud800').success).toBe(false);
  });
});
