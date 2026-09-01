import { PublicKey } from '@solana/web3.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  acknowledgeInterruptedReviewedMessagePrompt,
  listInterruptedReviewedMessagePrompts,
  recoverTrustedSignerReviewedMessagePrompt,
} from '../../src/features/workflows/ReviewedMessagePromptRecovery';

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58();

function prompt() {
  return {
    signingId: 'api:asset_preference:7de4ba54-d1c8-4df3-9e3d-6b3047160f72',
    requestedAtMs: 1_800_000_000_000,
    trustedSignerHandoffPhase: null,
    reviewedMessage: {
      type: 'SIGN_REVIEWED_API_INTENT' as const,
      tabId: 7,
      origin: 'https://collectorcrypt.com',
      routeKey: 'https://collectorcrypt.com/assets/solana/example',
      targetMint: key(4),
      address: key(3),
      chain: 'solana:localnet' as const,
      intent: {
        intentVersion: 1 as const,
        action: 'asset_preference' as const,
        chain: 'solana' as const,
        clusterGenesisHash: key(1),
        programId: key(2),
        signer: key(3),
        mint: key(4),
        acceptingOffers: true,
        issuedAtUnix: '1800000000',
        expiresAtUnix: '1800000300',
        nonce: '7de4ba54-d1c8-4df3-9e3d-6b3047160f72',
      },
      timeoutMs: 60_000,
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('sidepanel reviewed-message crash recovery', () => {
  it('lists the exact persisted claim and sends only an explicit ACK, never a sign command', async () => {
    const expected = prompt();
    const sendMessage = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, result: { prompts: [expected] } })
      .mockResolvedValueOnce({
        ok: true,
        result: { signingId: expected.signingId, acknowledged: true },
      });
    vi.stubGlobal('chrome', { runtime: { sendMessage } });

    const [listed] = await listInterruptedReviewedMessagePrompts();
    expect(listed).toEqual(expected);
    expect(sendMessage).toHaveBeenNthCalledWith(1, {
      type: 'LIST_INTERRUPTED_REVIEWED_MESSAGE_PROMPTS',
    });
    await acknowledgeInterruptedReviewedMessagePrompt(listed!);
    expect(sendMessage).toHaveBeenNthCalledWith(2, {
      type: 'ACKNOWLEDGE_INTERRUPTED_REVIEWED_MESSAGE_PROMPT',
      reviewedMessage: expected.reviewedMessage,
    });
    expect(
      sendMessage.mock.calls.some(
        ([message]) =>
          message.type === 'SIGN_REVIEWED_OFFER' || message.type === 'SIGN_REVIEWED_API_INTENT',
      ),
    ).toBe(false);
  });

  it('rejects an ACK response for another signing identity', async () => {
    const expected = prompt();
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn().mockResolvedValue({
          ok: true,
          result: { signingId: 'api:asset_preference:other', acknowledged: true },
        }),
      },
    });
    await expect(acknowledgeInterruptedReviewedMessagePrompt(expected)).rejects.toThrow(
      /identity changed/,
    );
  });

  it('pulls an exact launched result without sending an acknowledgement or new command shape', async () => {
    const expected = { ...prompt(), trustedSignerHandoffPhase: 'launch_attempted' as const };
    const sendMessage = vi.fn().mockResolvedValue({
      ok: true,
      result: {
        address: expected.reviewedMessage.address,
        intent: expected.reviewedMessage.intent,
        signatureBase58: 'signature',
      },
    });
    vi.stubGlobal('chrome', { runtime: { sendMessage } });

    await recoverTrustedSignerReviewedMessagePrompt(expected);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(sendMessage).toHaveBeenCalledWith(expected.reviewedMessage);
  });

  it('re-lists a structured recovery failure and keeps a still-live exact attempt visible', async () => {
    const expected = { ...prompt(), trustedSignerHandoffPhase: 'launch_attempted' as const };
    const sendMessage = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        error: {
          code: 'TRUSTED_SIGNER_RESULT_PENDING',
          message: 'Signer has not returned a terminal result.',
          userCancelled: false,
          retryable: true,
        },
      })
      .mockResolvedValueOnce({ ok: true, result: { prompts: [expected] } });
    vi.stubGlobal('chrome', { runtime: { sendMessage } });

    await expect(recoverTrustedSignerReviewedMessagePrompt(expected)).rejects.toThrow(
      /RESULT_PENDING/,
    );
    expect(sendMessage).toHaveBeenNthCalledWith(2, {
      type: 'LIST_INTERRUPTED_REVIEWED_MESSAGE_PROMPTS',
    });
  });

  it('treats a terminal cancellation as complete only after re-list proves removal', async () => {
    const expected = { ...prompt(), trustedSignerHandoffPhase: 'cancelled_pending_ack' as const };
    const sendMessage = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        error: {
          code: 'USER_CANCELLED',
          message: 'Signer rejected the request.',
          userCancelled: true,
          retryable: false,
        },
      })
      .mockResolvedValueOnce({ ok: true, result: { prompts: [] } });
    vi.stubGlobal('chrome', { runtime: { sendMessage } });

    await expect(recoverTrustedSignerReviewedMessagePrompt(expected)).resolves.toBeUndefined();
  });
});
