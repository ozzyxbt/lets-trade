import { encodeSignedIntent } from '@desk/api-client';
import {
  bytesToBase64,
  bytesToHex,
  decodeCanonicalOffer,
  encodeBase58,
  encodeCanonicalOffer,
  hashCanonicalOffer,
} from '@desk/domain';
import { CLASSIC_TOKEN_PROGRAM_ID, createOfferSignatureEnvelope } from '@desk/solana-client';
import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import {
  reviewedMessageAllowsPausedProtocol,
  validateReviewedApiIntentSigningCommand,
  validateReviewedOfferSigningCommand,
} from '../../src/bridge/reviewed-message-signing';

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58();
const nowUnix = 1_800_000_000n;

function offerFixture(giveCount = 1) {
  const maker = key(3);
  const clusterGenesisHash = key(1);
  const programId = key(2);
  const targetMint = key(4);
  const canonicalOffer = encodeCanonicalOffer({
    version: 1,
    chain: 'solana',
    clusterGenesisHash,
    programId,
    maker,
    taker: null,
    get: [
      {
        type: 'nft',
        mint: targetMint,
        tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
        amount: '1',
      },
    ],
    give: Array.from({ length: giveCount }, (_, index) => ({
      type: 'nft' as const,
      mint: key(10 + index),
      tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
      amount: '1' as const,
    })),
    expiryUnix: '2000000000',
    nonce: '7',
    salt: 'ab'.repeat(32),
  });
  const common = {
    tabId: 7,
    origin: 'https://collectorcrypt.com',
    routeKey: 'https://collectorcrypt.com/assets/solana/example',
    targetMint,
    address: maker,
    chain: 'solana:localnet' as const,
  };
  return { maker, clusterGenesisHash, programId, targetMint, canonicalOffer, common };
}

describe('reviewed exact-message signing', () => {
  it('blocks offer signing while paused but allows every observation-only API intent', () => {
    expect(reviewedMessageAllowsPausedProtocol({ type: 'SIGN_REVIEWED_OFFER' })).toBe(false);
    for (const action of ['offer_attempt', 'cancel_observation', 'asset_preference'] as const) {
      expect(
        reviewedMessageAllowsPausedProtocol({
          type: 'SIGN_REVIEWED_API_INTENT',
          intent: { action },
        }),
      ).toBe(true);
    }
  });

  it('derives only the exact compact offer envelope and binds prerequisite workflows/snapshot', async () => {
    const fixture = offerFixture();
    const command = {
      type: 'SIGN_REVIEWED_OFFER' as const,
      ...fixture.common,
      programId: fixture.programId,
      expectedClusterGenesisHash: fixture.clusterGenesisHash,
      canonicalOfferBase64: bytesToBase64(fixture.canonicalOffer),
      createPrepWorkflowId: 'create:offer',
      altWorkflowId: 'alt:offer',
      lookupTable: { address: key(80), addresses: [key(81)] },
      timeoutMs: 60_000,
    };
    const validated = await validateReviewedOfferSigningCommand(command, nowUnix);
    const offerHash = await hashCanonicalOffer(decodeCanonicalOffer(fixture.canonicalOffer));
    expect(validated.offerHash).toBe(bytesToHex(offerHash));
    expect(validated.message).toEqual(createOfferSignatureEnvelope(offerHash));

    await expect(
      validateReviewedOfferSigningCommand({ ...command, address: key(99) }, nowUnix),
    ).rejects.toMatchObject({ code: 'OWNER_MISMATCH' });
  });

  it('rejects a composer offer above the measured safe cap', async () => {
    const fixture = offerFixture(3);
    await expect(
      validateReviewedOfferSigningCommand(
        {
          type: 'SIGN_REVIEWED_OFFER',
          ...fixture.common,
          programId: fixture.programId,
          expectedClusterGenesisHash: fixture.clusterGenesisHash,
          canonicalOfferBase64: bytesToBase64(fixture.canonicalOffer),
          createPrepWorkflowId: 'create:offer',
          altWorkflowId: 'alt:offer',
          lookupTable: { address: key(80), addresses: [key(81)] },
          timeoutMs: 60_000,
        },
        nowUnix,
      ),
    ).rejects.toMatchObject({ code: 'TRANSACTION_TOO_LARGE' });
  });

  it('encodes an exact workflow-bound cancel intent with a <=300 second lifetime', async () => {
    const fixture = offerFixture();
    const offerHash = bytesToHex(
      await hashCanonicalOffer(decodeCanonicalOffer(fixture.canonicalOffer)),
    );
    const intent = {
      intentVersion: 1 as const,
      action: 'cancel_observation' as const,
      chain: 'solana' as const,
      clusterGenesisHash: fixture.clusterGenesisHash,
      programId: fixture.programId,
      signer: fixture.maker,
      offerHash,
      canonicalOfferBase64: bytesToBase64(fixture.canonicalOffer),
      txSignature: encodeBase58(new Uint8Array(64).fill(7)),
      issuedAtUnix: nowUnix.toString(),
      expiresAtUnix: (nowUnix + 300n).toString(),
      nonce: '7de4ba54-d1c8-4df3-9e3d-6b3047160f72',
    };
    const validated = await validateReviewedApiIntentSigningCommand(
      {
        type: 'SIGN_REVIEWED_API_INTENT',
        ...fixture.common,
        workflowId: 'cancel:offer',
        intent,
        timeoutMs: 60_000,
      },
      nowUnix,
    );
    const { canonicalOfferBase64, ...signedIntent } = intent;
    expect(canonicalOfferBase64).toBe(bytesToBase64(fixture.canonicalOffer));
    expect(validated.message).toEqual(encodeSignedIntent(signedIntent));

    await expect(
      validateReviewedApiIntentSigningCommand(
        {
          type: 'SIGN_REVIEWED_API_INTENT',
          ...fixture.common,
          workflowId: 'cancel:offer',
          intent: { ...intent, expiresAtUnix: (nowUnix + 301n).toString() },
          timeoutMs: 60_000,
        },
        nowUnix,
      ),
    ).rejects.toThrow(/300 seconds/);
  });

  it('does not allow standalone lifecycle intents or a workflow on asset preference', async () => {
    const fixture = offerFixture();
    const commonIntent = {
      intentVersion: 1 as const,
      chain: 'solana' as const,
      clusterGenesisHash: fixture.clusterGenesisHash,
      programId: fixture.programId,
      signer: fixture.maker,
      issuedAtUnix: nowUnix.toString(),
      expiresAtUnix: (nowUnix + 60n).toString(),
      nonce: '7de4ba54-d1c8-4df3-9e3d-6b3047160f72',
    };
    await expect(
      validateReviewedApiIntentSigningCommand(
        {
          type: 'SIGN_REVIEWED_API_INTENT',
          ...fixture.common,
          intent: {
            ...commonIntent,
            action: 'asset_preference',
            mint: fixture.targetMint,
            acceptingOffers: true,
          },
          workflowId: 'not-allowed',
          timeoutMs: 60_000,
        },
        nowUnix,
      ),
    ).rejects.toThrow(/do not use a transaction workflow/);
  });
});
