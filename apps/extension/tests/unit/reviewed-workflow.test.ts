import { createTransactionOrchestrationState } from '@desk/solana-client';
import { bytesToBase64 } from '@desk/domain';
import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import {
  ReviewedTransactionCommandSchema,
  type ReviewedTransactionCommand,
} from '../../src/bridge/reviewed-signing';
import { parseReviewedWorkflowResponse } from '../../src/features/workflows/reviewed-workflow';
import { RuntimeMessageSchema } from '../../src/messaging/runtime';

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58();

function fixture() {
  const workflowId = 'cancel:abc:123';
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
  const orchestration = createTransactionOrchestrationState({
    operationId: workflowId,
    operation: 'cancel',
    unsignedTransactionDigest: 'ab'.repeat(32),
    recentBlockhash: blockhash,
    lastValidBlockHeight: '500',
    maxSimulationAttempts: 1,
  });
  return { workflowId, reviewedTransaction, orchestration };
}

describe('reviewed workflow UI boundary', () => {
  it.each(['cancel', 'atomic_fill'] as const)(
    'accepts builder-shaped %s key order after runtime Zod normalization',
    (action) => {
      const base = fixture();
      // Cancel/fill builders spread wallet fields before walletId. The runtime
      // schema reconstructs those fields in schema order; semantic equality
      // must not depend on JavaScript insertion order.
      const builderShaped = {
        type: 'SIGN_REVIEWED_TRANSACTION' as const,
        tabId: base.reviewedTransaction.tabId,
        origin: base.reviewedTransaction.origin,
        routeKey: base.reviewedTransaction.routeKey,
        targetMint: base.reviewedTransaction.targetMint,
        address: base.reviewedTransaction.address,
        chain: base.reviewedTransaction.chain,
        walletId: 'standard:phantom' as const,
        transactionBase64: base.reviewedTransaction.transactionBase64,
        transactionKind: action === 'cancel' ? ('legacy' as const) : ('versioned' as const),
        timeoutMs: 60_000,
        review:
          action === 'cancel'
            ? base.reviewedTransaction.review
            : {
                action: 'atomic_fill' as const,
                payer: base.reviewedTransaction.address,
                recentBlockhash: base.reviewedTransaction.review.recentBlockhash,
                expectedClusterGenesisHash:
                  base.reviewedTransaction.review.expectedClusterGenesisHash,
                programId: base.reviewedTransaction.review.programId,
                canonicalOfferBase64: 'AQID',
                makerSignatureBase64: bytesToBase64(new Uint8Array(64).fill(1)),
                instructions: [
                  {
                    programId: base.reviewedTransaction.review.programId,
                    accounts: [],
                    dataBase64: 'AQID',
                  },
                ],
                lookupTable: { address: key(12), addresses: [key(13)] },
              },
      };
      const workflowId = `${action}:builder-order`;
      const orchestration = createTransactionOrchestrationState({
        operationId: workflowId,
        operation: action === 'cancel' ? 'cancel' : 'accept',
        unsignedTransactionDigest: 'cd'.repeat(32),
        recentBlockhash: builderShaped.review.recentBlockhash,
        lastValidBlockHeight: '500',
        maxSimulationAttempts: 1,
      });
      const parsedRuntime = RuntimeMessageSchema.parse({
        type: 'PREPARE_REVIEWED_TRANSACTION_WORKFLOW',
        workflowId,
        reviewedTransaction: builderShaped,
        lastValidBlockHeight: '500',
        expiresAtMs: 1_900_000_000_000,
      });
      if (parsedRuntime.type !== 'PREPARE_REVIEWED_TRANSACTION_WORKFLOW') {
        throw new Error('unexpected runtime command');
      }
      expect(
        parseReviewedWorkflowResponse(
          {
            ok: true,
            result: {
              workflow: {
                workflowId,
                reviewedTransaction: parsedRuntime.reviewedTransaction,
                orchestration,
              },
              action: null,
            },
          },
          {
            workflowId,
            reviewedTransaction: builderShaped as ReviewedTransactionCommand,
          },
        ),
      ).not.toBeNull();
    },
  );

  it('strictly derives the next action from the persisted orchestration state', () => {
    const expected = fixture();
    const view = parseReviewedWorkflowResponse(
      {
        ok: true,
        result: {
          workflow: {
            workflowId: expected.workflowId,
            reviewedTransaction: expected.reviewedTransaction,
            orchestration: expected.orchestration,
          },
          action: { kind: 'untrusted_projection' },
        },
      },
      expected,
    );
    expect(view?.action.kind).toBe('simulate_exact_unsigned_transaction');
    expect(view?.walletPromptInterrupted).toBe(false);
  });

  it('surfaces a persisted prompt claim as explicit recovery, never a new prompt', () => {
    const expected = fixture();
    const view = parseReviewedWorkflowResponse(
      {
        ok: true,
        result: {
          workflow: {
            workflowId: expected.workflowId,
            reviewedTransaction: expected.reviewedTransaction,
            orchestration: expected.orchestration,
            walletPromptClaim: {
              phase: 'prelaunch',
              requestedAtMs: 1_800_000_000_000,
            },
            trustedSignerHandoffPhase: 'launch_attempted',
          },
          action: null,
        },
      },
      expected,
    );
    expect(view?.walletPromptInterrupted).toBe(true);
    expect(view?.trustedSignerHandoffPhase).toBe('launch_attempted');
    expect(view?.action.kind).toBe('simulate_exact_unsigned_transaction');
  });

  it('rejects a workflow id collision bound to different reviewed bytes', () => {
    const expected = fixture();
    expect(() =>
      parseReviewedWorkflowResponse(
        {
          ok: true,
          result: {
            workflow: {
              workflowId: expected.workflowId,
              reviewedTransaction: {
                ...expected.reviewedTransaction,
                transactionBase64: 'BAUG',
              },
              orchestration: expected.orchestration,
            },
            action: null,
          },
        },
        expected,
      ),
    ).toThrow(/does not match this exact reviewed transaction/);
  });

  it('surfaces structured background refusal messages', () => {
    const expected = fixture();
    expect(() =>
      parseReviewedWorkflowResponse(
        {
          ok: false,
          error: {
            code: 'TRUSTED_WALLET_TRANSPORT_REQUIRED',
            message: 'Trusted signer required.',
            userCancelled: false,
            retryable: false,
          },
        },
        expected,
      ),
    ).toThrow(/TRUSTED_WALLET_TRANSPORT_REQUIRED: Trusted signer required/);
  });
});
