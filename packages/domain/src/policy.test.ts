import { describe, expect, it } from 'vitest';

import {
  CanonicalOfferPolicyError,
  getCanonicalOfferPolicyViolations,
  validateCanonicalOfferPolicy,
} from './policy.js';

const ADDRESS = [
  '11111111111111111111111111111111',
  '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
  '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
  'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8',
  'GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq',
  'LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfcY',
  'QWmroo4YnnMqYW3cnxWkFdaTxGD3P7vMSzwMHGbUzwF',
] as const;

const OFFER = {
  version: 1,
  chain: 'solana',
  clusterGenesisHash: ADDRESS[1],
  programId: ADDRESS[2],
  maker: ADDRESS[3],
  taker: null,
  get: [{ type: 'nft', mint: ADDRESS[4], tokenProgram: ADDRESS[5], amount: '1' }],
  give: [{ type: 'spl_token', mint: ADDRESS[6], amountBaseUnits: '1' }],
  expiryUnix: '1100',
  nonce: '7',
  salt: '00'.repeat(32),
} as const;

const POLICY = {
  clusterGenesisHash: ADDRESS[1],
  programId: ADDRESS[2],
  usdcMint: ADDRESS[6],
  allowedTokenPrograms: [ADDRESS[5]],
  maxGiveNfts: 4,
  minNonce: '7',
  nowUnix: '1000',
  maxExpiryWindowSeconds: '100',
} as const;

describe('contextual canonical offer policy', () => {
  it('accepts exact config, equal min nonce, and max expiry boundary', () => {
    expect(validateCanonicalOfferPolicy(OFFER, POLICY)).toMatchObject({ nonce: '7' });
  });

  it('requires expiry strictly in the future', () => {
    const violations = getCanonicalOfferPolicyViolations({ ...OFFER, expiryUnix: '1000' }, POLICY);
    expect(violations.map(({ code }) => code)).toContain('expiry_not_future');
  });

  it('reports all independent domain separation and policy violations', () => {
    const badOffer = {
      ...OFFER,
      clusterGenesisHash: ADDRESS[0],
      programId: ADDRESS[1],
      give: [{ type: 'spl_token', mint: ADDRESS[2], amountBaseUnits: '1' }],
      expiryUnix: '1101',
      nonce: '6',
    } as const;
    const codes = getCanonicalOfferPolicyViolations(badOffer, POLICY).map(({ code }) => code);
    expect(codes).toEqual([
      'cluster_mismatch',
      'program_mismatch',
      'usdc_mint_mismatch',
      'nonce_below_minimum',
      'expiry_window_exceeded',
    ]);
    expect(() => validateCanonicalOfferPolicy(badOffer, POLICY)).toThrow(CanonicalOfferPolicyError);
  });
});
