import { PublicKey, type PublicKeyInitData } from '@solana/web3.js';

import {
  AllowlistKind,
  BPF_LOADER_UPGRADEABLE_PROGRAM_ID,
  METAPLEX_TOKEN_METADATA_PROGRAM_ID,
  PDA_SEEDS,
} from './constants.js';
import { SolanaClientError } from './errors.js';

export type DerivedPda = Readonly<{
  address: PublicKey;
  bump: number;
}>;

export function toPublicKey(value: PublicKeyInitData, field = 'address'): PublicKey {
  try {
    if (typeof value === 'number') throw new Error('numeric public keys are not accepted');
    if ((value instanceof Uint8Array || Array.isArray(value)) && value.length !== 32) {
      throw new Error('public key byte input must contain exactly 32 bytes');
    }
    return value instanceof PublicKey ? value : new PublicKey(value);
  } catch (cause) {
    throw new SolanaClientError(
      'INVALID_ADDRESS',
      `${field} must be a 32-byte Solana address.`,
      cause,
    );
  }
}

function derivePda(programId: PublicKeyInitData, seeds: readonly Uint8Array[]): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [...seeds],
    toPublicKey(programId, 'programId'),
  );
  return { address, bump };
}

function exactBytes(value: Uint8Array, length: number, field: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new SolanaClientError(
      field === 'offerHash' ? 'INVALID_OFFER_HASH' : 'INTENT_MISMATCH',
      `${field} must contain exactly ${length} bytes.`,
    );
  }
  return value;
}

export function deriveProtocolConfigPda(programId: PublicKeyInitData): DerivedPda {
  return derivePda(programId, [PDA_SEEDS.config]);
}

export function deriveProgramDataPda(programId: PublicKeyInitData): DerivedPda {
  return derivePda(BPF_LOADER_UPGRADEABLE_PROGRAM_ID, [
    toPublicKey(programId, 'programId').toBytes(),
  ]);
}

export function deriveSettlementAuthorityPda(programId: PublicKeyInitData): DerivedPda {
  return derivePda(programId, [PDA_SEEDS.authority]);
}

export function deriveAllowlistEntryPda(
  programId: PublicKeyInitData,
  kind: AllowlistKind,
  key: PublicKeyInitData,
): DerivedPda {
  if (kind !== AllowlistKind.VerifiedCollection && kind !== AllowlistKind.Mint) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Unsupported allowlist kind.');
  }
  return derivePda(programId, [
    PDA_SEEDS.allowlist,
    Uint8Array.of(kind),
    toPublicKey(key, 'allowlist key').toBytes(),
  ]);
}

export function deriveMakerStatePda(
  programId: PublicKeyInitData,
  maker: PublicKeyInitData,
): DerivedPda {
  return derivePda(programId, [PDA_SEEDS.maker, toPublicKey(maker, 'maker').toBytes()]);
}

export function deriveCancelReceiptPda(
  programId: PublicKeyInitData,
  maker: PublicKeyInitData,
  offerHash: Uint8Array,
): DerivedPda {
  return derivePda(programId, [
    PDA_SEEDS.cancel,
    toPublicKey(maker, 'maker').toBytes(),
    exactBytes(offerHash, 32, 'offerHash'),
  ]);
}

export function deriveFillReceiptPda(
  programId: PublicKeyInitData,
  offerHash: Uint8Array,
): DerivedPda {
  return derivePda(programId, [PDA_SEEDS.fill, exactBytes(offerHash, 32, 'offerHash')]);
}

export function deriveMetadataPda(mint: PublicKeyInitData): DerivedPda {
  return derivePda(METAPLEX_TOKEN_METADATA_PROGRAM_ID, [
    new TextEncoder().encode('metadata'),
    METAPLEX_TOKEN_METADATA_PROGRAM_ID.toBytes(),
    toPublicKey(mint, 'mint').toBytes(),
  ]);
}
