import {
  PACKET_DATA_SIZE,
  TransactionMessage,
  VersionedTransaction,
  type PublicKeyInitData,
  type TransactionInstruction,
} from '@solana/web3.js';

import { SolanaClientError } from './errors.js';
import {
  validateSignedReviewedTransaction,
  validateUnsignedReviewedTransaction,
  type DecodedTransactionIntent,
  type ReviewedUnsignedTransaction,
} from './intent.js';
import { toPublicKey } from './pda.js';
import { getVersionedTransactionWireSize } from './v0.js';

export type BuildDeterministicLegacyTransactionParams = Readonly<{
  payer: PublicKeyInitData;
  recentBlockhash: string;
  instructions: readonly TransactionInstruction[];
}>;

export type BuiltUnsignedLegacyTransaction = Readonly<{
  transaction: VersionedTransaction;
  serializedTransaction: Uint8Array;
  wireSize: number;
  packetLimit: number;
  staticAccountCount: number;
}>;

/** Deterministic packet-bounded builder for create/cancel preparation transactions. */
export function buildDeterministicLegacyTransaction(
  params: BuildDeterministicLegacyTransactionParams,
): BuiltUnsignedLegacyTransaction {
  if (params.instructions.length === 0) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Transaction must contain an instruction.');
  }
  const payer = toPublicKey(params.payer, 'payer');
  const instructions = [...params.instructions];
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: params.recentBlockhash,
    instructions,
  }).compileToLegacyMessage();
  const wireSize = getVersionedTransactionWireSize(message);
  if (wireSize > PACKET_DATA_SIZE) {
    throw new SolanaClientError(
      'TRANSACTION_TOO_LARGE',
      `Legacy transaction requires ${wireSize} bytes; packet limit is ${PACKET_DATA_SIZE}.`,
    );
  }
  const transaction = new VersionedTransaction(message);
  const serializedTransaction = transaction.serialize();
  if (serializedTransaction.length !== wireSize) {
    throw new SolanaClientError(
      'MALFORMED_TRANSACTION',
      'Calculated and serialized legacy transaction sizes differ.',
    );
  }
  validateUnsignedLegacyTransaction(serializedTransaction, {
    payer,
    recentBlockhash: params.recentBlockhash,
    instructions,
  });
  return {
    transaction,
    serializedTransaction,
    wireSize,
    packetLimit: PACKET_DATA_SIZE,
    staticAccountCount: message.accountKeys.length,
  };
}

function assertPacketBoundedLegacy(serializedTransaction: Uint8Array): void {
  if (serializedTransaction.length > PACKET_DATA_SIZE) {
    throw new SolanaClientError(
      'TRANSACTION_TOO_LARGE',
      `Serialized transaction exceeds the ${PACKET_DATA_SIZE}-byte packet limit.`,
    );
  }
}

export function validateUnsignedLegacyTransaction(
  serializedUnsignedTransaction: Uint8Array,
  reviewed: ReviewedUnsignedTransaction,
): DecodedTransactionIntent {
  assertPacketBoundedLegacy(serializedUnsignedTransaction);
  const decoded = validateUnsignedReviewedTransaction(serializedUnsignedTransaction, reviewed);
  if (decoded.version !== 'legacy') {
    throw new SolanaClientError('INTENT_MISMATCH', 'Expected a legacy transaction.');
  }
  return decoded;
}

/** Post-wallet gate: exact reviewed message, packet bound, and every required signature present. */
export function validateSignedLegacyTransaction(
  serializedSignedTransaction: Uint8Array,
  reviewed: ReviewedUnsignedTransaction,
): DecodedTransactionIntent {
  assertPacketBoundedLegacy(serializedSignedTransaction);
  const decoded = validateSignedReviewedTransaction(serializedSignedTransaction, reviewed);
  if (decoded.version !== 'legacy') {
    throw new SolanaClientError('INTENT_MISMATCH', 'Expected a legacy transaction.');
  }
  return decoded;
}
