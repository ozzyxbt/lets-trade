import { describe, expect, it } from 'vitest';

import { AllowlistKind } from './constants.js';
import {
  deriveAllowlistEntryPda,
  deriveCancelReceiptPda,
  deriveFillReceiptPda,
  deriveMakerStatePda,
  deriveProgramDataPda,
  deriveProtocolConfigPda,
  deriveSettlementAuthorityPda,
  toPublicKey,
} from './pda.js';
import { GET_MINT, MAKER, OFFER_HASH, PROGRAM } from './test-fixtures.js';

describe('settlement PDA derivation', () => {
  it('matches fixed seed snapshots', () => {
    expect(deriveProtocolConfigPda(PROGRAM)).toMatchObject({
      address: expect.objectContaining({}),
      bump: 255,
    });
    expect(deriveProtocolConfigPda(PROGRAM).address.toBase58()).toBe(
      '3U4LPDtauNdntc4DocYz8rXbqg4LNnQ1XkbTgjB2SFd5',
    );
    expect(deriveProgramDataPda(PROGRAM).address.toBase58()).toBe(
      '6QqhM6ffwu1gjQ5Da5wqjSFmQZeoh4Gmyb6hAxBUcYAH',
    );
    expect(deriveSettlementAuthorityPda(PROGRAM).address.toBase58()).toBe(
      '6mo2w9DNBkNymprjXeGYk9cqC2tLw1DArb4gNmcZE37A',
    );
    expect(deriveMakerStatePda(PROGRAM, MAKER)).toEqual(expect.objectContaining({ bump: 253 }));
    expect(deriveMakerStatePda(PROGRAM, MAKER).address.toBase58()).toBe(
      '2tHqoqVAks5HATFvp4YgV8iTRuz3vJsJgT118BzitsxS',
    );
    expect(deriveCancelReceiptPda(PROGRAM, MAKER, OFFER_HASH).address.toBase58()).toBe(
      'ESdtjmZ8TY42uqzDu3tCXxRvve8BjtyzvTkgAduwZgzz',
    );
    expect(deriveFillReceiptPda(PROGRAM, OFFER_HASH).address.toBase58()).toBe(
      'Bc273Zv1hJbj3ia4H8GgomawY1MugzPJFur7oEAR9Ujw',
    );
    expect(deriveAllowlistEntryPda(PROGRAM, AllowlistKind.Mint, GET_MINT).address.toBase58()).toBe(
      'C6kC2YqV49NwtRHzQBevwaCHk85L9cCFntbBgCeG1ooo',
    );
  });

  it('domain-separates all receipt and allowlist seeds', () => {
    const collection = deriveAllowlistEntryPda(
      PROGRAM,
      AllowlistKind.VerifiedCollection,
      GET_MINT,
    ).address;
    const mint = deriveAllowlistEntryPda(PROGRAM, AllowlistKind.Mint, GET_MINT).address;
    expect(collection.equals(mint)).toBe(false);
    expect(deriveCancelReceiptPda(PROGRAM, MAKER, OFFER_HASH).address.equals(mint)).toBe(false);
  });

  it('rejects non-32-byte offer hashes', () => {
    expect(() => deriveFillReceiptPda(PROGRAM, new Uint8Array(31))).toThrowError(
      expect.objectContaining({ code: 'INVALID_OFFER_HASH' }),
    );
    expect(() => toPublicKey(Uint8Array.of(1), 'short address')).toThrowError(
      expect.objectContaining({ code: 'INVALID_ADDRESS' }),
    );
    expect(() => toPublicKey(1, 'numeric address')).toThrowError(
      expect.objectContaining({ code: 'INVALID_ADDRESS' }),
    );
  });
});
