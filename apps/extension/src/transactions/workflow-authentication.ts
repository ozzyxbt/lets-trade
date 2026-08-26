import { base64ToBytes } from '@desk/domain';
import { digestTransactionBytes, SolanaClientError } from '@desk/solana-client';

import { validateSignedReviewedTransactionCommand } from '../bridge/reviewed-signing';
import {
  assertWalletPreservedTransaction,
  assertWalletSignatureAuthentic,
} from '../bridge/transaction-integrity';
import {
  extractReviewedTransactionSignature,
  type TransactionWorkflowRecord,
} from './workflow-store';

type PersistedWorkflowProof = Pick<
  TransactionWorkflowRecord,
  'reviewedTransaction' | 'orchestration' | 'signedTransactionBase64'
>;

/**
 * Re-authenticates hostile persisted bytes before they can prove a send,
 * observation, or lifecycle-message prerequisite. `semanticRpcUrl` adds the
 * exact action-specific builder/compute/ALT gate without reapplying historical
 * resource expiry (the lifecycle intent has its own bounded timestamp).
 */
export async function authenticatePersistedReviewedTransaction(
  record: PersistedWorkflowProof,
  options: Readonly<{ semanticRpcUrl?: string }> = {},
): Promise<Uint8Array> {
  if (record.signedTransactionBase64 === null) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Signed transaction bytes are required for authenticated workflow proof.',
    );
  }
  const signedBytes = base64ToBytes(record.signedTransactionBase64);
  assertWalletPreservedTransaction({
    unsignedTransaction: base64ToBytes(record.reviewedTransaction.transactionBase64),
    signedTransaction: signedBytes,
    kind: record.reviewedTransaction.transactionKind,
    expectedSigner: record.reviewedTransaction.address,
  });
  await assertWalletSignatureAuthentic({
    signedTransaction: signedBytes,
    kind: record.reviewedTransaction.transactionKind,
    expectedSigner: record.reviewedTransaction.address,
  });
  const digest = await digestTransactionBytes(signedBytes);
  const signature = extractReviewedTransactionSignature(signedBytes, record.reviewedTransaction);
  if (
    record.orchestration.signedTransactionDigest !== digest ||
    record.orchestration.signature !== signature
  ) {
    throw new SolanaClientError(
      'INVALID_SIGNATURE',
      'Persisted signed bytes differ from the exact attempted signature identity.',
    );
  }
  if (options.semanticRpcUrl !== undefined) {
    // -1 bypasses only historical offer-expiry authorization. Exact compiled
    // bytes, builders, signer, blockhash, compute policy, and frozen ALT remain
    // fully validated. Current prompt/resource authorization is checked by the
    // dedicated finalized workflow/domain gate.
    await validateSignedReviewedTransactionCommand(record.reviewedTransaction, signedBytes, -1n, {
      rpcUrl: options.semanticRpcUrl,
    });
  }
  return signedBytes;
}
