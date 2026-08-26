import {
  bytesToBase64,
  bytesToHex,
  encodeBase58,
  encodeCanonicalOffer,
  sha256,
} from '@desk/domain';
import { createOfferSignatureEnvelope } from '@desk/solana-client';
import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import {
  presentOffer,
  rankReviewableOffers,
  verifyOfferForReview,
} from '../../src/features/offers/offer-review';
import type { OfferDetailResponse, ProtocolConfigResponse } from '../../src/lib/api';

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const address = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58();

async function validFixture(signatureMode: 'compact' | 'legacy' = 'compact'): Promise<{
  detail: OfferDetailResponse;
  config: ProtocolConfigResponse;
  targetMint: string;
}> {
  const keys = (await crypto.subtle.generateKey('Ed25519', true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const maker = encodeBase58(publicKey);
  const targetMint = address(3);
  const config = {
    chain: 'solana',
    cluster: 'localnet',
    clusterGenesisHash: address(1),
    programId: address(2),
    usdcMint: address(5),
    allowedTokenPrograms: [TOKEN_PROGRAM],
    maxGiveNfts: 4,
    maxOfferTtlSeconds: 259_200,
    feeBps: 0,
    commitment: 'confirmed',
    finality: 'finalized',
  } satisfies ProtocolConfigResponse;
  const canonicalBytes = encodeCanonicalOffer({
    version: 1,
    chain: 'solana',
    clusterGenesisHash: config.clusterGenesisHash,
    programId: config.programId,
    maker,
    taker: null,
    get: [{ type: 'nft', mint: targetMint, tokenProgram: TOKEN_PROGRAM, amount: '1' }],
    give: [
      { type: 'nft', mint: address(4), tokenProgram: TOKEN_PROGRAM, amount: '1' },
      { type: 'spl_token', mint: config.usdcMint, amountBaseUnits: '400000000' },
    ],
    expiryUnix: '2000000000',
    nonce: '7',
    salt: 'ab'.repeat(32),
  });
  const offerHash = await sha256(canonicalBytes);
  const signableBytes =
    signatureMode === 'compact' ? createOfferSignatureEnvelope(offerHash) : canonicalBytes;
  const signableBuffer = new Uint8Array(signableBytes.length);
  signableBuffer.set(signableBytes);
  const signature = new Uint8Array(
    await crypto.subtle.sign('Ed25519', keys.privateKey, signableBuffer.buffer),
  );
  const detail = {
    offerHash: bytesToHex(offerHash),
    maker,
    taker: null,
    get: {
      type: 'nft',
      asset: {
        chain: 'solana',
        mint: targetMint,
        standard: 'metaplex_nft',
        tokenProgram: TOKEN_PROGRAM,
      },
    },
    give: [
      { type: 'spl_token', mint: config.usdcMint, amount: '400000000', decimals: 6 },
      {
        type: 'nft',
        asset: {
          chain: 'solana',
          mint: address(4),
          standard: 'metaplex_nft',
          tokenProgram: TOKEN_PROGRAM,
        },
      },
    ],
    expiry: '2000000000',
    status: 'open',
    validity: { state: 'valid', reason: null, checkedSlot: '42' },
    presentation: {
      note: 'Offchain note',
      marketplace: 'collector_crypt',
      pageUrl: `https://collectorcrypt.com/assets/solana/${targetMint}`,
    },
    advisoryValues: null,
    createdAt: '2026-08-24T00:00:00.000Z',
    updatedAt: '2026-08-24T00:00:00.000Z',
    canonicalBytesBase64: bytesToBase64(canonicalBytes),
    makerSignatureBase58: encodeBase58(signature),
    sourceAccounts: {
      giveNfts: [{ mint: address(4), tokenAccount: address(6) }],
      usdcTokenAccount: address(7),
    },
    lookupTable: {
      address: address(8),
      addresses: [address(9)],
    },
  } satisfies OfferDetailResponse;
  return { detail, config, targetMint };
}

describe('offer lifecycle and exact review', () => {
  it('verifies hash, signed domain, displayed legs, and maker signature', async () => {
    const fixture = await validFixture();
    const review = await verifyOfferForReview({
      ...fixture,
      expectedMint: fixture.targetMint,
      nowUnix: 1_900_000_000n,
    });
    expect(review.signatureVerified).toBe(true);
    expect(review.feeBps).toBe(0);
    expect(review.canonical.give).toHaveLength(2);
  });

  it('fails closed when API presentation changes an exact amount', async () => {
    const fixture = await validFixture();
    const detail: OfferDetailResponse = {
      ...fixture.detail,
      give: fixture.detail.give.map((leg) =>
        leg.type === 'spl_token' ? { ...leg, amount: '400000001' } : leg,
      ),
    };
    await expect(
      verifyOfferForReview({
        detail,
        config: fixture.config,
        expectedMint: fixture.targetMint,
        nowUnix: 1_900_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'PRESENTATION_MISMATCH' });
  });

  it('rejects a legacy maker signature over raw canonical bytes', async () => {
    const fixture = await validFixture('legacy');
    await expect(
      verifyOfferForReview({
        ...fixture,
        expectedMint: fixture.targetMint,
        nowUnix: 1_900_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_MAKER_SIGNATURE' });
  });

  it('projects expiry at equality and ranks only valid, unexpired exact-mint offers', async () => {
    const { detail, targetMint } = await validFixture();
    expect(presentOffer(detail, targetMint, 2_000_000_000n)).toMatchObject({
      lifecycle: 'expired',
      canReview: false,
    });
    const older = { ...detail, offerHash: '00'.repeat(32), createdAt: '2026-08-23T00:00:00.000Z' };
    const ranked = rankReviewableOffers([older, detail], targetMint, 1_900_000_000n);
    expect(ranked.map((offer) => offer.offerHash)).toEqual([detail.offerHash, older.offerHash]);
  });
});
