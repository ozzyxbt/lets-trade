import {
  PACKET_DATA_SIZE,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
  type PublicKeyInitData,
  type TransactionInstruction,
  type VersionedMessage,
} from '@solana/web3.js';

import { SolanaClientError } from './errors.js';
import { assertAtomicFillInstructionSequence } from './instructions.js';
import {
  validateSignedReviewedTransaction,
  validateUnsignedReviewedTransaction,
  type DecodedTransactionIntent,
  type ReviewedUnsignedTransaction,
} from './intent.js';
import { toPublicKey } from './pda.js';

export { PACKET_DATA_SIZE as SOLANA_PACKET_DATA_SIZE };

export type AddressLookupTableSnapshot = Readonly<{
  address: PublicKeyInitData;
  /** Exact ordered address list observed at the commitment used for review. */
  addresses: readonly PublicKeyInitData[];
}>;

export type ReviewedAddressLookupTable = Readonly<{
  account: AddressLookupTableAccount;
  snapshot: AddressLookupTableSnapshot;
}>;

export type BuiltUnsignedV0Transaction = Readonly<{
  transaction: VersionedTransaction;
  serializedTransaction: Uint8Array;
  wireSize: number;
  packetLimit: number;
  staticAccountCount: number;
  lookupWritableCount: number;
  lookupReadonlyCount: number;
}>;

function shortvecLength(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Short-vector length is invalid.');
  }
  let remainder = value;
  let length = 0;
  do {
    length += 1;
    remainder = Math.floor(remainder / 128);
  } while (remainder > 0);
  return length;
}

/**
 * Calculates exact over-the-wire bytes without invoking web3.js's 1232-byte
 * serialization guard, so oversized legacy candidates can be benchmarked.
 */
export function getVersionedTransactionWireSize(message: VersionedMessage): number {
  const signatureCount = message.header.numRequiredSignatures;
  let messageSize = message.version === 0 ? 1 : 0;
  messageSize += 3;
  messageSize += shortvecLength(message.staticAccountKeys.length);
  messageSize += message.staticAccountKeys.length * 32;
  messageSize += 32;
  messageSize += shortvecLength(message.compiledInstructions.length);
  for (const instruction of message.compiledInstructions) {
    messageSize += 1;
    messageSize += shortvecLength(instruction.accountKeyIndexes.length);
    messageSize += instruction.accountKeyIndexes.length;
    messageSize += shortvecLength(instruction.data.length);
    messageSize += instruction.data.length;
  }
  if (message.version === 0) {
    messageSize += shortvecLength(message.addressTableLookups.length);
    for (const lookup of message.addressTableLookups) {
      messageSize += 32;
      messageSize += shortvecLength(lookup.writableIndexes.length);
      messageSize += lookup.writableIndexes.length;
      messageSize += shortvecLength(lookup.readonlyIndexes.length);
      messageSize += lookup.readonlyIndexes.length;
    }
  }
  return shortvecLength(signatureCount) + signatureCount * 64 + messageSize;
}

/**
 * Pins both the lookup-table account key and its complete ordered contents.
 * An RPC-fetched table is not trusted merely because it has the expected key.
 */
export function assertAddressLookupTableSnapshot(lookupTable: ReviewedAddressLookupTable): void {
  const expectedKey = toPublicKey(lookupTable.snapshot.address, 'lookup table address');
  if (!lookupTable.account.key.equals(expectedKey)) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Address lookup table account does not match the reviewed table address.',
    );
  }
  if (!lookupTable.account.isActive()) {
    throw new SolanaClientError('ADDRESS_LOOKUP_MISMATCH', 'Address lookup table is deactivated.');
  }
  const actualAddresses = lookupTable.account.state.addresses;
  const expectedAddresses = lookupTable.snapshot.addresses;
  if (
    actualAddresses.length === 0 ||
    actualAddresses.length > 256 ||
    actualAddresses.length !== expectedAddresses.length
  ) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Address lookup table length does not match the reviewed snapshot.',
    );
  }

  const seen = new Set<string>();
  for (let index = 0; index < actualAddresses.length; index += 1) {
    const actual = actualAddresses[index]!;
    const expected = toPublicKey(expectedAddresses[index]!, `lookup table address ${index}`);
    const address = actual.toBase58();
    if (seen.has(address)) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        'Address lookup table contains duplicate addresses.',
      );
    }
    seen.add(address);
    if (!actual.equals(expected)) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        `Address lookup table differs from the reviewed snapshot at index ${index}.`,
      );
    }
  }
}

function assertSingleReviewedLookup(
  message: VersionedMessage,
  lookupTable: ReviewedAddressLookupTable,
): void {
  if (message.version !== 0) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Expected a version-0 transaction message.');
  }
  if (message.addressTableLookups.length !== 1) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Version-0 fill must use exactly one reviewed address lookup table.',
    );
  }
  const [lookup] = message.addressTableLookups;
  if (lookup === undefined || !lookup.accountKey.equals(lookupTable.account.key)) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Compiled transaction references an unexpected address lookup table.',
    );
  }
  if (lookup.writableIndexes.length === 0 && lookup.readonlyIndexes.length === 0) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Reviewed address lookup table did not load any transaction accounts.',
    );
  }

  const seenIndexes = new Set<number>();
  for (const index of [...lookup.writableIndexes, ...lookup.readonlyIndexes]) {
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= lookupTable.account.state.addresses.length ||
      seenIndexes.has(index)
    ) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        'Compiled transaction contains an invalid or duplicate lookup-table index.',
      );
    }
    seenIndexes.add(index);
  }
}

export type BuildDeterministicV0TransactionParams = Readonly<{
  payer: PublicKeyInitData;
  recentBlockhash: string;
  instructions: readonly TransactionInstruction[];
  lookupTable: ReviewedAddressLookupTable;
}>;

/** Builds and self-validates one deterministic unsigned v0 transaction. */
export function buildDeterministicV0Transaction(
  params: BuildDeterministicV0TransactionParams,
): BuiltUnsignedV0Transaction {
  assertAddressLookupTableSnapshot(params.lookupTable);
  const payer = toPublicKey(params.payer, 'payer');
  const instructions = [...params.instructions];
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: params.recentBlockhash,
    instructions,
  }).compileToV0Message([params.lookupTable.account]);
  assertSingleReviewedLookup(message, params.lookupTable);

  const wireSize = getVersionedTransactionWireSize(message);
  if (wireSize > PACKET_DATA_SIZE) {
    throw new SolanaClientError(
      'TRANSACTION_TOO_LARGE',
      `Version-0 transaction requires ${wireSize} bytes; packet limit is ${PACKET_DATA_SIZE}.`,
    );
  }

  const transaction = new VersionedTransaction(message);
  const serializedTransaction = transaction.serialize();
  if (serializedTransaction.length !== wireSize) {
    throw new SolanaClientError(
      'MALFORMED_TRANSACTION',
      'Calculated and serialized version-0 transaction sizes differ.',
    );
  }
  validateUnsignedReviewedTransaction(
    serializedTransaction,
    {
      payer,
      recentBlockhash: params.recentBlockhash,
      instructions,
    },
    [params.lookupTable.account],
  );

  const [lookup] = message.addressTableLookups;
  if (lookup === undefined) {
    throw new SolanaClientError('ADDRESS_LOOKUP_MISMATCH', 'Compiled lookup is missing.');
  }
  return {
    transaction,
    serializedTransaction,
    wireSize,
    packetLimit: PACKET_DATA_SIZE,
    staticAccountCount: message.staticAccountKeys.length,
    lookupWritableCount: lookup.writableIndexes.length,
    lookupReadonlyCount: lookup.readonlyIndexes.length,
  };
}

export type AtomicFillReview = Readonly<{
  programId: PublicKeyInitData;
  canonicalOffer: Uint8Array;
  makerSignature: Uint8Array;
}>;

export type BuildDeterministicV0AtomicFillTransactionParams =
  BuildDeterministicV0TransactionParams & AtomicFillReview;

/**
 * Strict atomic-fill builder. In addition to byte-exact instruction review it
 * recomputes the canonical hash and binds it to the compact Ed25519 envelope.
 */
export async function buildDeterministicV0AtomicFillTransaction(
  params: BuildDeterministicV0AtomicFillTransactionParams,
): Promise<BuiltUnsignedV0Transaction> {
  await assertAtomicFillInstructionSequence(params.instructions, params);
  const built = buildDeterministicV0Transaction(params);
  await validateUnsignedV0AtomicFillTransaction(
    built.serializedTransaction,
    params,
    params.lookupTable,
  );
  return built;
}

export async function validateUnsignedV0AtomicFillTransaction(
  serializedUnsignedTransaction: Uint8Array,
  reviewed: ReviewedUnsignedTransaction & AtomicFillReview,
  lookupTable: ReviewedAddressLookupTable,
): Promise<DecodedTransactionIntent> {
  assertAddressLookupTableSnapshot(lookupTable);
  if (serializedUnsignedTransaction.length > PACKET_DATA_SIZE) {
    throw new SolanaClientError(
      'TRANSACTION_TOO_LARGE',
      `Serialized transaction exceeds the ${PACKET_DATA_SIZE}-byte packet limit.`,
    );
  }
  let transaction: VersionedTransaction;
  try {
    transaction = VersionedTransaction.deserialize(serializedUnsignedTransaction);
  } catch (cause) {
    throw new SolanaClientError(
      'MALFORMED_TRANSACTION',
      'Version-0 transaction bytes could not be decoded safely.',
      cause,
    );
  }
  assertSingleReviewedLookup(transaction.message, lookupTable);
  const decoded = validateUnsignedReviewedTransaction(serializedUnsignedTransaction, reviewed, [
    lookupTable.account,
  ]);
  if (decoded.version !== 0) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Expected a version-0 transaction.');
  }

  await assertAtomicFillInstructionSequence(decoded.instructions, reviewed);
  return decoded;
}

/** Post-wallet accept gate: exact reviewed v0/ALT intent plus every required signature present. */
export async function validateSignedV0AtomicFillTransaction(
  serializedSignedTransaction: Uint8Array,
  reviewed: ReviewedUnsignedTransaction & AtomicFillReview,
  lookupTable: ReviewedAddressLookupTable,
): Promise<DecodedTransactionIntent> {
  assertAddressLookupTableSnapshot(lookupTable);
  if (serializedSignedTransaction.length > PACKET_DATA_SIZE) {
    throw new SolanaClientError(
      'TRANSACTION_TOO_LARGE',
      `Serialized transaction exceeds the ${PACKET_DATA_SIZE}-byte packet limit.`,
    );
  }
  let transaction: VersionedTransaction;
  try {
    transaction = VersionedTransaction.deserialize(serializedSignedTransaction);
  } catch (cause) {
    throw new SolanaClientError(
      'MALFORMED_TRANSACTION',
      'Signed version-0 transaction bytes could not be decoded safely.',
      cause,
    );
  }
  assertSingleReviewedLookup(transaction.message, lookupTable);
  const decoded = validateSignedReviewedTransaction(serializedSignedTransaction, reviewed, [
    lookupTable.account,
  ]);
  if (decoded.version !== 0) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Expected a version-0 transaction.');
  }
  await assertAtomicFillInstructionSequence(decoded.instructions, reviewed);
  return decoded;
}
