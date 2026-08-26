import { bytesEqual } from '@desk/domain';
import {
  TransactionMessage,
  VersionedTransaction,
  type AccountMeta,
  type AddressLookupTableAccount,
  type PublicKey,
  type PublicKeyInitData,
  type TransactionInstruction,
  type TransactionVersion,
} from '@solana/web3.js';

import { CLASSIC_TOKEN_PROGRAM_ID } from './constants.js';
import { SolanaClientError } from './errors.js';
import { assertAtomicFillInstructionSequence } from './instructions.js';
import { toPublicKey } from './pda.js';

export type DecodedTransactionIntent = Readonly<{
  version: TransactionVersion;
  payer: PublicKey;
  recentBlockhash: string;
  instructions: readonly TransactionInstruction[];
  signatureCount: number;
  signatures: readonly Uint8Array[];
}>;

export type ExactAccountIntent = Readonly<{
  pubkey: PublicKeyInitData;
  isSigner: boolean;
  isWritable: boolean;
}>;

export type ExactInstructionIntent = Readonly<{
  programId: PublicKeyInitData;
  accounts: readonly ExactAccountIntent[];
  data: Uint8Array;
}>;

export type ExactTransactionIntent = Readonly<{
  payer: PublicKeyInitData;
  recentBlockhash?: string;
  instructions: readonly ExactInstructionIntent[];
}>;

export function decodeSerializedTransactionIntent(
  serializedTransaction: Uint8Array,
  addressLookupTableAccounts: readonly AddressLookupTableAccount[] = [],
): DecodedTransactionIntent {
  if (!(serializedTransaction instanceof Uint8Array) || serializedTransaction.length === 0) {
    throw new SolanaClientError('MALFORMED_TRANSACTION', 'Serialized transaction is empty.');
  }
  try {
    const transaction = VersionedTransaction.deserialize(serializedTransaction);
    if (!bytesEqual(transaction.serialize(), serializedTransaction)) {
      throw new SolanaClientError(
        'MALFORMED_TRANSACTION',
        'Serialized transaction is not canonically encoded.',
      );
    }
    if (
      transaction.message.version === 0 &&
      transaction.message.addressTableLookups.length > 0 &&
      addressLookupTableAccounts.length === 0
    ) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_REQUIRED',
        'Address lookup table accounts are required to inspect this transaction.',
      );
    }
    const decompiled =
      addressLookupTableAccounts.length === 0
        ? TransactionMessage.decompile(transaction.message)
        : TransactionMessage.decompile(transaction.message, {
            addressLookupTableAccounts: [...addressLookupTableAccounts],
          });
    return {
      version: transaction.version,
      payer: decompiled.payerKey,
      recentBlockhash: decompiled.recentBlockhash,
      instructions: decompiled.instructions,
      signatureCount: transaction.signatures.length,
      signatures: transaction.signatures.map((signature) => new Uint8Array(signature)),
    };
  } catch (cause) {
    if (cause instanceof SolanaClientError) throw cause;
    throw new SolanaClientError(
      'MALFORMED_TRANSACTION',
      'Transaction bytes could not be decoded safely.',
      cause,
    );
  }
}

function assertAccountMeta(actual: AccountMeta, expected: ExactAccountIntent, index: number): void {
  if (
    !actual.pubkey.equals(toPublicKey(expected.pubkey, `instruction account ${index}`)) ||
    actual.isSigner !== expected.isSigner ||
    actual.isWritable !== expected.isWritable
  ) {
    throw new SolanaClientError(
      'WRONG_ACCOUNTS',
      `Instruction account ${index} does not match the reviewed intent.`,
    );
  }
}

export function assertExactInstructionIntent(
  actual: TransactionInstruction,
  expected: ExactInstructionIntent,
  instructionIndex?: number,
): void {
  const label = instructionIndex === undefined ? 'Instruction' : `Instruction ${instructionIndex}`;
  if (!actual.programId.equals(toPublicKey(expected.programId, 'expected programId'))) {
    throw new SolanaClientError(
      'WRONG_PROGRAM',
      `${label} program does not match the reviewed intent.`,
    );
  }
  if (actual.keys.length !== expected.accounts.length) {
    throw new SolanaClientError(
      'WRONG_ACCOUNTS',
      `${label} account count does not match the reviewed intent.`,
    );
  }
  for (let index = 0; index < actual.keys.length; index += 1) {
    assertAccountMeta(actual.keys[index]!, expected.accounts[index]!, index);
  }
  if (!bytesEqual(new Uint8Array(actual.data), expected.data)) {
    const isApproveChecked =
      actual.programId.equals(CLASSIC_TOKEN_PROGRAM_ID) &&
      actual.data[0] === 13 &&
      expected.data[0] === 13;
    throw new SolanaClientError(
      isApproveChecked ? 'WRONG_AMOUNTS' : 'INTENT_MISMATCH',
      `${label} data does not match the reviewed intent.`,
    );
  }
}

function effectiveInstructionIntents(expected: ExactTransactionIntent): ExactInstructionIntent[] {
  const payer = toPublicKey(expected.payer, 'expected payer').toBase58();
  const signerAddresses = new Set<string>([payer]);
  const writableAddresses = new Set<string>([payer]);
  for (const instruction of expected.instructions) {
    for (const account of instruction.accounts) {
      const address = toPublicKey(account.pubkey, 'expected instruction account').toBase58();
      if (account.isSigner) signerAddresses.add(address);
      if (account.isWritable) writableAddresses.add(address);
    }
  }
  return expected.instructions.map((instruction) => ({
    ...instruction,
    accounts: instruction.accounts.map((account) => {
      const address = toPublicKey(account.pubkey, 'expected instruction account').toBase58();
      return {
        ...account,
        isSigner: signerAddresses.has(address),
        isWritable: writableAddresses.has(address),
      };
    }),
  }));
}

/**
 * Decodes wallet-bound bytes and requires byte-for-byte instruction intent.
 * No unreviewed program, account, signer/writable flag, or amount data is allowed.
 */
export function validateSerializedTransactionIntent(
  serializedTransaction: Uint8Array,
  expected: ExactTransactionIntent,
  addressLookupTableAccounts: readonly AddressLookupTableAccount[] = [],
): DecodedTransactionIntent {
  const decoded = decodeSerializedTransactionIntent(
    serializedTransaction,
    addressLookupTableAccounts,
  );
  if (!decoded.payer.equals(toPublicKey(expected.payer, 'expected payer'))) {
    throw new SolanaClientError('WRONG_ACCOUNTS', 'Transaction payer changed after review.');
  }
  if (
    expected.recentBlockhash !== undefined &&
    decoded.recentBlockhash !== expected.recentBlockhash
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Transaction blockhash changed after review.');
  }
  const effectiveInstructions = effectiveInstructionIntents(expected);
  if (decoded.instructions.length !== effectiveInstructions.length) {
    throw new SolanaClientError(
      'WRONG_INSTRUCTION_ORDER',
      'Transaction instruction count changed after review.',
    );
  }
  for (let index = 0; index < decoded.instructions.length; index += 1) {
    assertExactInstructionIntent(
      decoded.instructions[index]!,
      effectiveInstructions[index]!,
      index,
    );
  }
  return decoded;
}

export function instructionToExactIntent(
  instruction: TransactionInstruction,
): ExactInstructionIntent {
  return {
    programId: instruction.programId,
    accounts: instruction.keys.map((key) => ({ ...key })),
    data: new Uint8Array(instruction.data),
  };
}

export type ReviewedUnsignedTransaction = Readonly<{
  payer: PublicKeyInitData;
  recentBlockhash?: string;
  instructions: readonly TransactionInstruction[];
}>;

/**
 * Final pre-signing gate for unsigned wallet-bound bytes. The decoded wire
 * transaction must exactly equal the locally reviewed instruction objects.
 */
export function validateUnsignedReviewedTransaction(
  serializedUnsignedTransaction: Uint8Array,
  reviewed: ReviewedUnsignedTransaction,
  addressLookupTableAccounts: readonly AddressLookupTableAccount[] = [],
): DecodedTransactionIntent {
  const exact: ExactTransactionIntent = {
    payer: reviewed.payer,
    instructions: reviewed.instructions.map(instructionToExactIntent),
    ...(reviewed.recentBlockhash === undefined
      ? {}
      : { recentBlockhash: reviewed.recentBlockhash }),
  };
  const decoded = validateSerializedTransactionIntent(
    serializedUnsignedTransaction,
    exact,
    addressLookupTableAccounts,
  );
  if (decoded.signatures.some((signature) => signature.some((byte) => byte !== 0))) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Expected an unsigned transaction before reviewed wallet signing.',
    );
  }
  return decoded;
}

/** Final post-wallet gate: the reviewed message is exact and all required signatures exist. */
export function validateSignedReviewedTransaction(
  serializedSignedTransaction: Uint8Array,
  reviewed: ReviewedUnsignedTransaction,
  addressLookupTableAccounts: readonly AddressLookupTableAccount[] = [],
): DecodedTransactionIntent {
  const exact: ExactTransactionIntent = {
    payer: reviewed.payer,
    instructions: reviewed.instructions.map(instructionToExactIntent),
    ...(reviewed.recentBlockhash === undefined
      ? {}
      : { recentBlockhash: reviewed.recentBlockhash }),
  };
  const decoded = validateSerializedTransactionIntent(
    serializedSignedTransaction,
    exact,
    addressLookupTableAccounts,
  );
  if (
    decoded.signatureCount === 0 ||
    decoded.signatures.some((signature) => signature.every((byte) => byte === 0))
  ) {
    throw new SolanaClientError(
      'INVALID_SIGNATURE',
      'Every required transaction signature must be present after wallet signing.',
    );
  }
  return decoded;
}

/** Exact pre-signing validation plus V1's compute → ATA → Ed25519 → fill rule. */
export async function validateUnsignedAtomicFillTransaction(
  serializedUnsignedTransaction: Uint8Array,
  reviewed: ReviewedUnsignedTransaction &
    Readonly<{
      programId: PublicKeyInitData;
      canonicalOffer: Uint8Array;
      makerSignature: Uint8Array;
    }>,
  addressLookupTableAccounts: readonly AddressLookupTableAccount[] = [],
): Promise<DecodedTransactionIntent> {
  const decoded = validateUnsignedReviewedTransaction(
    serializedUnsignedTransaction,
    reviewed,
    addressLookupTableAccounts,
  );
  await assertAtomicFillInstructionSequence(decoded.instructions, reviewed);
  return decoded;
}
