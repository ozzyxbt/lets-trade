import { encodeBase58 } from '@desk/domain';
import {
  createTransactionOrchestrationState,
  reduceTransactionOrchestration,
} from '@desk/solana-client';
import { PublicKey } from '@solana/web3.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ReviewedTransactionCommandSchema } from '../../src/bridge/reviewed-signing';
import {
  listRecoverableReviewedTransactionWorkflows,
  type RecoverableReviewedWorkflowView,
} from '../../src/features/workflows/reviewed-workflow';
import {
  recoverReviewedTransactionWorkflow,
  reviewedTransactionRecoveryDisposition,
} from '../../src/features/workflows/ReviewedTransactionWorkflowRecovery';

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58();

function fixture() {
  const workflowId = 'accept:recovery:blockhash';
  const blockhash = key(8);
  const reviewedTransaction = ReviewedTransactionCommandSchema.parse({
    type: 'SIGN_REVIEWED_TRANSACTION',
    tabId: 1,
    origin: 'https://collectorcrypt.com',
    routeKey: 'https://collectorcrypt.com/assets/solana/test',
    targetMint: key(4),
    walletId: 'standard:phantom',
    address: key(3),
    chain: 'solana:localnet',
    transactionBase64: 'AQID',
    transactionKind: 'legacy',
    timeoutMs: 60_000,
    review: {
      action: 'cancel',
      payer: key(3),
      recentBlockhash: blockhash,
      expectedClusterGenesisHash: key(1),
      programId: key(2),
      canonicalOfferBase64: 'AQID',
    },
  });
  let orchestration = createTransactionOrchestrationState({
    operationId: workflowId,
    operation: 'cancel',
    unsignedTransactionDigest: 'ab'.repeat(32),
    recentBlockhash: blockhash,
    lastValidBlockHeight: '500',
    maxSimulationAttempts: 1,
  });
  orchestration = reduceTransactionOrchestration(orchestration, {
    type: 'simulation_succeeded',
    unsignedTransactionDigest: 'ab'.repeat(32),
    unitsConsumed: 100,
  });
  orchestration = reduceTransactionOrchestration(orchestration, {
    type: 'wallet_signed',
    unsignedTransactionDigest: 'ab'.repeat(32),
    recentBlockhash: blockhash,
    signedTransactionDigest: 'cd'.repeat(32),
    signature: encodeBase58(new Uint8Array(64).fill(7)),
  });
  orchestration = reduceTransactionOrchestration(orchestration, {
    type: 'send_result',
    signedTransactionDigest: 'cd'.repeat(32),
    signature: encodeBase58(new Uint8Array(64).fill(7)),
    outcome: 'accepted',
  });
  return { workflowId, reviewedTransaction, orchestration };
}

afterEach(() => vi.unstubAllGlobals());

describe('sidepanel persisted transaction recovery', () => {
  it('discovers and observes an attempted old-document signature without sign or resend', async () => {
    const expected = fixture();
    const record = {
      ...expected,
      walletPromptClaim: null,
      sendClaim: null,
      expiresAtMs: 1_900_000_000_000,
      documentMatches: false,
      observationOnly: true,
      canAbandon: false,
    };
    const sendMessage = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, result: { workflows: [record] } })
      .mockResolvedValueOnce({ ok: true, result: { workflow: record, action: null } });
    vi.stubGlobal('chrome', { runtime: { sendMessage } });

    const [listed] = await listRecoverableReviewedTransactionWorkflows();
    expect(listed?.view).toMatchObject({
      documentMatches: false,
      postSendObservationOnly: true,
    });
    const recovered = await recoverReviewedTransactionWorkflow(listed!, 'observe');
    expect(recovered?.view.orchestration.phase).toBe('confirming');
    expect(sendMessage).toHaveBeenNthCalledWith(2, {
      type: 'OBSERVE_REVIEWED_TRANSACTION_WORKFLOW',
      workflowId: expected.workflowId,
    });
    expect(
      sendMessage.mock.calls.some(
        ([message]) =>
          message.type === 'SIGN_REVIEWED_TRANSACTION_WORKFLOW' ||
          message.type === 'SEND_REVIEWED_TRANSACTION_WORKFLOW',
      ),
    ).toBe(false);
  });

  it('updates the visible recovery state after observation reaches finality', async () => {
    const expected = fixture();
    const finalized = reduceTransactionOrchestration(expected.orchestration, {
      type: 'confirmation_observed',
      signature: expected.orchestration.signature!,
      blockHeight: '490',
      status: 'finalized',
    });
    const workflow: RecoverableReviewedWorkflowView = {
      workflowId: expected.workflowId,
      reviewedTransaction: expected.reviewedTransaction,
      view: {
        orchestration: expected.orchestration,
        action: { kind: 'poll_finalized_signature', signature: expected.orchestration.signature! },
        walletPromptInterrupted: false,
        trustedSignerHandoffPhase: null,
        postSendObservationOnly: true,
        documentMatches: false,
        canAbandon: false,
        altLifecycleState: null,
      },
    };
    const sendMessage = vi.fn().mockResolvedValue({
      ok: true,
      result: {
        workflow: {
          ...expected,
          orchestration: finalized,
          walletPromptClaim: null,
          sendClaim: null,
          documentMatches: false,
          observationOnly: true,
          canAbandon: false,
        },
        action: null,
      },
    });
    vi.stubGlobal('chrome', { runtime: { sendMessage } });

    const recovered = await recoverReviewedTransactionWorkflow(workflow, 'observe');
    expect(recovered?.view.orchestration.phase).toBe('finalized');
    expect(reviewedTransactionRecoveryDisposition(recovered!)).toBe('terminal');
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('only abandons an unsent old-document workflow and requires fresh review', async () => {
    const expected = fixture();
    const initial = createTransactionOrchestrationState({
      operationId: expected.workflowId,
      operation: 'cancel',
      unsignedTransactionDigest: 'ab'.repeat(32),
      recentBlockhash: expected.reviewedTransaction.review.recentBlockhash,
      lastValidBlockHeight: '500',
    });
    const workflow: RecoverableReviewedWorkflowView = {
      workflowId: expected.workflowId,
      reviewedTransaction: expected.reviewedTransaction,
      view: {
        orchestration: initial,
        action: {
          kind: 'simulate_exact_unsigned_transaction',
          unsignedTransactionDigest: 'ab'.repeat(32),
        },
        walletPromptInterrupted: false,
        trustedSignerHandoffPhase: null,
        postSendObservationOnly: false,
        documentMatches: false,
        canAbandon: true,
        altLifecycleState: null,
      },
    };
    const sendMessage = vi.fn().mockResolvedValue({
      ok: true,
      result: { workflow: null, action: null },
    });
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    await recoverReviewedTransactionWorkflow(workflow, 'abandon');
    expect(sendMessage).toHaveBeenCalledWith({
      type: 'ABANDON_REVIEWED_TRANSACTION_WORKFLOW',
      workflowId: expected.workflowId,
    });
  });
});
