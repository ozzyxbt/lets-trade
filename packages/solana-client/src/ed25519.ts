import { bytesEqual } from '@desk/domain';
import {
  Ed25519Program,
  type PublicKeyInitData,
  type TransactionInstruction,
} from '@solana/web3.js';

import { SolanaClientError } from './errors.js';
import { toPublicKey } from './pda.js';

const ED25519_HEADER_LENGTH = 16;
const CURRENT_INSTRUCTION_INDEX = 0xffff;
const OFFER_SIGNATURE_DOMAIN_TAG = new TextEncoder().encode('DESK_OFFER_HASH');
export const OFFER_SIGNATURE_ENVELOPE_VERSION = 1;
export const OFFER_SIGNATURE_ENVELOPE_LENGTH = 48;

function readU16(data: Uint8Array, offset: number): number {
  return data[offset]! | (data[offset + 1]! << 8);
}

function boundedSlice(data: Uint8Array, offset: number, length: number, field: string): Uint8Array {
  if (offset < ED25519_HEADER_LENGTH || offset + length > data.length) {
    throw new SolanaClientError('INVALID_SIGNATURE', `Invalid Ed25519 ${field} offset.`);
  }
  return data.slice(offset, offset + length);
}

export type Ed25519Verification = Readonly<{
  publicKey: Uint8Array;
  signature: Uint8Array;
  message: Uint8Array;
}>;

/**
 * Returns the exact 48-byte message signed by makers in V1:
 * `DESK_OFFER_HASH || u8(1) || SHA256(canonical_offer)`.
 */
export function createOfferSignatureEnvelope(offerHash: Uint8Array): Uint8Array {
  if (!(offerHash instanceof Uint8Array) || offerHash.length !== 32) {
    throw new SolanaClientError('INVALID_OFFER_HASH', 'Offer hash must contain exactly 32 bytes.');
  }
  const envelope = new Uint8Array(OFFER_SIGNATURE_ENVELOPE_LENGTH);
  envelope.set(OFFER_SIGNATURE_DOMAIN_TAG, 0);
  envelope[OFFER_SIGNATURE_DOMAIN_TAG.length] = OFFER_SIGNATURE_ENVELOPE_VERSION;
  envelope.set(offerHash, OFFER_SIGNATURE_DOMAIN_TAG.length + 1);
  return envelope;
}

/** Strictly decodes the compact V1 signature envelope and returns its offer hash. */
export function decodeOfferSignatureEnvelope(message: Uint8Array): Uint8Array {
  if (!(message instanceof Uint8Array) || message.length !== OFFER_SIGNATURE_ENVELOPE_LENGTH) {
    throw new SolanaClientError(
      'INVALID_SIGNATURE',
      `Offer signature envelope must contain exactly ${OFFER_SIGNATURE_ENVELOPE_LENGTH} bytes.`,
    );
  }
  if (
    !bytesEqual(
      message.subarray(0, OFFER_SIGNATURE_DOMAIN_TAG.length),
      OFFER_SIGNATURE_DOMAIN_TAG,
    ) ||
    message[OFFER_SIGNATURE_DOMAIN_TAG.length] !== OFFER_SIGNATURE_ENVELOPE_VERSION
  ) {
    throw new SolanaClientError(
      'INVALID_SIGNATURE',
      'Offer signature envelope domain or version is invalid.',
    );
  }
  return message.slice(OFFER_SIGNATURE_DOMAIN_TAG.length + 1);
}

export function createOfferSignatureVerificationInstruction(
  params: Readonly<{
    maker: PublicKeyInitData;
    offerHash: Uint8Array;
    signature: Uint8Array;
  }>,
): TransactionInstruction {
  if (params.signature.length !== 64) {
    throw new SolanaClientError('INVALID_SIGNATURE', 'Ed25519 signature must contain 64 bytes.');
  }
  const message = createOfferSignatureEnvelope(params.offerHash);
  return Ed25519Program.createInstructionWithPublicKey({
    publicKey: toPublicKey(params.maker, 'maker').toBytes(),
    message,
    signature: params.signature,
  });
}

/** Strictly decodes the one-signature, self-contained Ed25519 layout used by V1. */
export function decodeOfferSignatureVerificationInstruction(
  instruction: TransactionInstruction,
): Ed25519Verification {
  if (!instruction.programId.equals(Ed25519Program.programId) || instruction.keys.length !== 0) {
    throw new SolanaClientError('WRONG_PROGRAM', 'Expected a self-contained Ed25519 instruction.');
  }
  const data = new Uint8Array(instruction.data);
  if (data.length < ED25519_HEADER_LENGTH || data[0] !== 1 || data[1] !== 0) {
    throw new SolanaClientError('INVALID_SIGNATURE', 'Expected exactly one Ed25519 signature.');
  }
  const signatureOffset = readU16(data, 2);
  const signatureInstructionIndex = readU16(data, 4);
  const publicKeyOffset = readU16(data, 6);
  const publicKeyInstructionIndex = readU16(data, 8);
  const messageOffset = readU16(data, 10);
  const messageLength = readU16(data, 12);
  const messageInstructionIndex = readU16(data, 14);

  if (
    signatureInstructionIndex !== CURRENT_INSTRUCTION_INDEX ||
    publicKeyInstructionIndex !== CURRENT_INSTRUCTION_INDEX ||
    messageInstructionIndex !== CURRENT_INSTRUCTION_INDEX
  ) {
    throw new SolanaClientError(
      'INVALID_SIGNATURE',
      'Cross-instruction Ed25519 offsets are not accepted.',
    );
  }

  const publicKey = boundedSlice(data, publicKeyOffset, 32, 'public key');
  const signature = boundedSlice(data, signatureOffset, 64, 'signature');
  const message = boundedSlice(data, messageOffset, messageLength, 'message');
  if (
    publicKeyOffset !== ED25519_HEADER_LENGTH ||
    signatureOffset !== publicKeyOffset + publicKey.length ||
    messageOffset !== signatureOffset + signature.length ||
    messageOffset + message.length !== data.length
  ) {
    throw new SolanaClientError('INVALID_SIGNATURE', 'Ed25519 data is not canonically packed.');
  }
  return { publicKey, signature, message };
}

export function assertOfferSignatureVerification(
  instruction: TransactionInstruction,
  expected: Ed25519Verification,
): void {
  const actual = decodeOfferSignatureVerificationInstruction(instruction);
  if (!bytesEqual(actual.publicKey, expected.publicKey)) {
    throw new SolanaClientError('INVALID_SIGNATURE', 'Ed25519 maker public key does not match.');
  }
  if (!bytesEqual(actual.signature, expected.signature)) {
    throw new SolanaClientError('INVALID_SIGNATURE', 'Ed25519 signature does not match.');
  }
  if (!bytesEqual(actual.message, expected.message)) {
    throw new SolanaClientError('INVALID_SIGNATURE', 'Ed25519 message does not match.');
  }
}
