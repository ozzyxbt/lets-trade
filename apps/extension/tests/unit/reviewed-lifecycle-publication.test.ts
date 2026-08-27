import { bytesToBase64, encodeBase58, encodeCanonicalOffer } from '@desk/domain';
import { CLASSIC_TOKEN_PROGRAM_ID } from '@desk/solana-client';
import { PublicKey } from '@solana/web3.js';
import { describe, expect, it, vi } from 'vitest';

import {
  buildReviewedLifecycleCommand,
  lifecycleIntentNonce,
  signAndRecordReviewedLifecycle,
} from '../../src/features/workflows/reviewed-lifecycle-publication';

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58();
const signature = (byte: number) => encodeBase58(new Uint8Array(64).fill(byte));

function canonicalOfferBase64() {
  return bytesToBase64(
    encodeCanonicalOffer({
      version: 1,
      chain: 'solana',
      clusterGenesisHash: key(1),
      programId: key(2),
      maker: key(3),
      taker: null,
      get: [
        {
          type: 'nft',
          mint: key(4),
          tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
          amount: '1',
        },
      ],
      give: [
        {
          type: 'nft',
          mint: key(5),
          tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
          amount: '1',
        },
      ],
      expiryUnix: '2000000000',
      nonce: '7',
      salt: 'ab'.repeat(32),
    }),
  );
}

const wallet = {
  tabId: 7,
  origin: 'https://collectorcrypt.com',
  routeKey: 'https://collectorcrypt.com/assets/solana/example',
  targetMint: key(4),
  address: key(3),
  chain: 'solana:localnet' as const,
};

async function cancelCommand() {
  return buildReviewedLifecycleCommand({
    action: 'cancel_observation',
    wallet,
    programId: key(2),
    expectedClusterGenesisHash: key(1),
    canonicalOfferBase64: canonicalOfferBase64(),
    offerHash: '11'.repeat(32),
    workflowId: 'cancel:offer:hash',
    txSignature: signature(7),
    issuedAtUnix: 1_800_000_000n,
  });
}

async function attemptCommand() {
  return buildReviewedLifecycleCommand({
    action: 'offer_attempt',
    outcome: 'submitted',
    errorCode: null,
    wallet,
    programId: key(2),
    expectedClusterGenesisHash: key(1),
    canonicalOfferBase64: canonicalOfferBase64(),
    offerHash: '22'.repeat(32),
    workflowId: 'accept:offer:hash',
    txSignature: signature(8),
    issuedAtUnix: 1_800_000_000n,
  });
}

function signedIntent(command: Awaited<ReturnType<typeof cancelCommand>>) {
  if (command.intent.action === 'asset_preference') {
    throw new Error('Expected a lifecycle command fixture.');
  }
  const intent = { ...command.intent } as Record<string, unknown>;
  delete intent.canonicalOfferBase64;
  return intent;
}

describe('reviewed lifecycle publication', () => {
  it('derives one stable v4-shaped replay nonce for the exact observation', async () => {
    const input = {
      action: 'offer_attempt' as const,
      signer: key(3),
      offerHash: '22'.repeat(32),
      txSignature: signature(8),
      outcome: 'submitted' as const,
      errorCode: null,
    };
    const first = await lifecycleIntentNonce(input);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(await lifecycleIntentNonce(input)).toBe(first);
    expect(await lifecycleIntentNonce({ ...input, outcome: 'failed' })).not.toBe(first);
  });

  it('builds an exact workflow-bound command with a bounded lifetime', async () => {
    const command = await cancelCommand();
    expect(command.workflowId).toBe('cancel:offer:hash');
    expect(command.intent).toMatchObject({
      action: 'cancel_observation',
      signer: key(3),
      offerHash: '11'.repeat(32),
      issuedAtUnix: '1800000000',
      expiresAtUnix: '1800000300',
    });
    await expect(
      buildReviewedLifecycleCommand({
        action: 'cancel_observation',
        wallet,
        programId: key(2),
        expectedClusterGenesisHash: key(1),
        canonicalOfferBase64: canonicalOfferBase64(),
        offerHash: '11'.repeat(32),
        workflowId: 'cancel:offer:hash',
        txSignature: signature(7),
        issuedAtUnix: 1_800_000_000n,
        lifetimeSeconds: 301n,
      }),
    ).rejects.toThrow(/1\.\.300/u);
  });

  it('does nothing while either economic activation gate is closed', async () => {
    const command = await cancelCommand();
    const sendRuntimeMessage = vi.fn();
    const recordCancel = vi.fn();
    await expect(
      signAndRecordReviewedLifecycle({
        economicActionsEnabled: true,
        trustedTransportAvailable: false,
        command,
        sendRuntimeMessage,
        recordCancel,
      }),
    ).rejects.toThrow(/Trusted Desk wallet transport/u);
    expect(sendRuntimeMessage).not.toHaveBeenCalled();
    expect(recordCancel).not.toHaveBeenCalled();
  });

  it('records an exact signed cancellation and exact signed submitted attempt', async () => {
    const cancel = await cancelCommand();
    const cancelResult = await signAndRecordReviewedLifecycle({
      economicActionsEnabled: true,
      trustedTransportAvailable: true,
      command: cancel,
      sendRuntimeMessage: async () => ({
        ok: true,
        result: {
          address: wallet.address,
          intent: signedIntent(cancel),
          signatureBase58: signature(9),
          authorization: 'reviewed-trusted-origin',
        },
      }),
      recordCancel: async (_offerHash, request) => ({
        observation: 'unverified',
        txSignature: request.txSignature,
        status: 'cancelled',
        statusCommitment: 'finalized',
        createdAt: '2026-08-27T00:00:00.000Z',
      }),
    });
    expect(cancelResult.action).toBe('cancel_observation');

    const attempt = await attemptCommand();
    const attemptIntent = signedIntent(attempt);
    const attemptResult = await signAndRecordReviewedLifecycle({
      economicActionsEnabled: true,
      trustedTransportAvailable: true,
      command: attempt,
      sendRuntimeMessage: async () => ({
        ok: true,
        result: {
          address: wallet.address,
          intent: attemptIntent,
          signatureBase58: signature(10),
          authorization: 'reviewed-trusted-origin',
        },
      }),
      recordAttempt: async (_offerHash, request) => ({
        attemptId: '33'.repeat(32),
        observation: 'unverified',
        state: 'client_submitted',
        txSignature: request.txSignature,
        status: 'fill_pending',
        statusCommitment: 'processed',
        createdAt: '2026-08-27T00:00:00.000Z',
      }),
    });
    expect(attemptResult.action).toBe('offer_attempt');
  });

  it('rejects substituted signer or intent before the API call', async () => {
    const command = await cancelCommand();
    const recordCancel = vi.fn();
    for (const result of [
      { address: key(99), intent: signedIntent(command) },
      {
        address: wallet.address,
        intent: { ...signedIntent(command), txSignature: signature(12) },
      },
    ]) {
      await expect(
        signAndRecordReviewedLifecycle({
          economicActionsEnabled: true,
          trustedTransportAvailable: true,
          command,
          sendRuntimeMessage: async () => ({
            ok: true,
            result: {
              ...result,
              signatureBase58: signature(9),
              authorization: 'reviewed-trusted-origin',
            },
          }),
          recordCancel,
        }),
      ).rejects.toThrow(/differs from/u);
    }
    expect(recordCancel).not.toHaveBeenCalled();
  });
});
