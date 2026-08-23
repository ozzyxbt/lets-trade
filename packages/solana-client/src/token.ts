import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  type PublicKeyInitData,
} from '@solana/web3.js';

import { ASSOCIATED_TOKEN_PROGRAM_ID, CLASSIC_TOKEN_PROGRAM_ID } from './constants.js';
import { SolanaClientError } from './errors.js';
import { toPublicKey } from './pda.js';

const APPROVE_CHECKED_INSTRUCTION = 13;
const U64_MAX = 0xffff_ffff_ffff_ffffn;

export type EconomicAmount = bigint | string;

export function parseEconomicAmount(value: EconomicAmount, field = 'amount'): bigint {
  if (typeof value === 'number') {
    throw new SolanaClientError(
      'INVALID_AMOUNT',
      `${field} must be a bigint or canonical decimal string, never a JavaScript number.`,
    );
  }
  if (typeof value !== 'bigint' && !/^(?:0|[1-9][0-9]*)$/.test(value)) {
    throw new SolanaClientError('INVALID_AMOUNT', `${field} must be a canonical u64 decimal.`);
  }
  const parsed = typeof value === 'bigint' ? value : BigInt(value);
  if (parsed < 0n || parsed > U64_MAX) {
    throw new SolanaClientError('INVALID_AMOUNT', `${field} is outside the u64 range.`);
  }
  return parsed;
}

function encodeApproveCheckedData(amount: bigint, decimals: number): Uint8Array {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 0xff) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Token decimals must fit in u8.');
  }
  const output = new Uint8Array(10);
  output[0] = APPROVE_CHECKED_INSTRUCTION;
  let remaining = amount;
  for (let index = 0; index < 8; index += 1) {
    output[index + 1] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  output[9] = decimals;
  return output;
}

export type ClassicApproveCheckedParams = Readonly<{
  source: PublicKeyInitData;
  mint: PublicKeyInitData;
  owner: PublicKeyInitData;
  delegate: PublicKeyInitData;
  amount: EconomicAmount;
  decimals: number;
  tokenProgram?: PublicKeyInitData;
}>;

/** Builds SPL Token `ApproveChecked`; Token-2022 is intentionally rejected in V1. */
export function createClassicApproveCheckedInstruction(
  params: ClassicApproveCheckedParams,
): TransactionInstruction {
  const programId = toPublicKey(params.tokenProgram ?? CLASSIC_TOKEN_PROGRAM_ID, 'tokenProgram');
  if (!programId.equals(CLASSIC_TOKEN_PROGRAM_ID)) {
    throw new SolanaClientError(
      'UNSUPPORTED_TOKEN_PROGRAM',
      'V1 delegation supports only the classic SPL Token program.',
    );
  }
  const amount = parseEconomicAmount(params.amount);
  if (amount === 0n) {
    throw new SolanaClientError('INVALID_AMOUNT', 'Delegated amount must be positive.');
  }

  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: toPublicKey(params.source, 'source'), isSigner: false, isWritable: true },
      { pubkey: toPublicKey(params.mint, 'mint'), isSigner: false, isWritable: false },
      { pubkey: toPublicKey(params.delegate, 'delegate'), isSigner: false, isWritable: false },
      { pubkey: toPublicKey(params.owner, 'owner'), isSigner: true, isWritable: false },
    ],
    data: encodeApproveCheckedData(amount, params.decimals) as TransactionInstruction['data'],
  });
}

export function deriveAssociatedTokenAddress(
  params: Readonly<{
    owner: PublicKeyInitData;
    mint: PublicKeyInitData;
    tokenProgram?: PublicKeyInitData;
  }>,
): PublicKey {
  const owner = toPublicKey(params.owner, 'token owner');
  const mint = toPublicKey(params.mint, 'mint');
  const tokenProgram = toPublicKey(params.tokenProgram ?? CLASSIC_TOKEN_PROGRAM_ID, 'tokenProgram');
  if (!tokenProgram.equals(CLASSIC_TOKEN_PROGRAM_ID)) {
    throw new SolanaClientError(
      'UNSUPPORTED_TOKEN_PROGRAM',
      'V1 associated accounts support only classic SPL Token.',
    );
  }
  return PublicKey.findProgramAddressSync(
    [owner.toBytes(), tokenProgram.toBytes(), mint.toBytes()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

/** Creates the idempotent ATA instruction used before Ed25519 + fill. */
export function createIdempotentAssociatedTokenInstruction(
  params: Readonly<{
    payer: PublicKeyInitData;
    owner: PublicKeyInitData;
    mint: PublicKeyInitData;
    tokenProgram?: PublicKeyInitData;
  }>,
): TransactionInstruction {
  const tokenProgram = toPublicKey(params.tokenProgram ?? CLASSIC_TOKEN_PROGRAM_ID, 'tokenProgram');
  if (!tokenProgram.equals(CLASSIC_TOKEN_PROGRAM_ID)) {
    throw new SolanaClientError(
      'UNSUPPORTED_TOKEN_PROGRAM',
      'V1 associated accounts support only classic SPL Token.',
    );
  }
  const associatedToken = deriveAssociatedTokenAddress({
    owner: params.owner,
    mint: params.mint,
    tokenProgram,
  });
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: toPublicKey(params.payer, 'payer'), isSigner: true, isWritable: true },
      { pubkey: associatedToken, isSigner: false, isWritable: true },
      { pubkey: toPublicKey(params.owner, 'token owner'), isSigner: false, isWritable: false },
      { pubkey: toPublicKey(params.mint, 'mint'), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ],
    data: Uint8Array.of(1) as TransactionInstruction['data'],
  });
}

export type ClassicNftApprovalParams = Omit<ClassicApproveCheckedParams, 'amount' | 'decimals'>;

export function createClassicNftApprovalInstruction(
  params: ClassicNftApprovalParams,
): TransactionInstruction {
  return createClassicApproveCheckedInstruction({ ...params, amount: 1n, decimals: 0 });
}

export type DelegationLeg =
  | Readonly<{
      type: 'nft';
      source: PublicKeyInitData;
      mint: PublicKeyInitData;
      tokenProgram?: PublicKeyInitData;
    }>
  | Readonly<{
      type: 'spl_token';
      source: PublicKeyInitData;
      mint: PublicKeyInitData;
      amountBaseUnits: EconomicAmount;
      decimals: number;
      tokenProgram?: PublicKeyInitData;
    }>;

export function buildClassicDelegationInstructions(
  params: Readonly<{
    owner: PublicKeyInitData;
    settlementAuthority: PublicKeyInitData;
    legs: readonly DelegationLeg[];
  }>,
): TransactionInstruction[] {
  if (params.legs.length === 0) {
    throw new SolanaClientError('INTENT_MISMATCH', 'At least one delegation leg is required.');
  }
  const seenSources = new Set<string>();
  return params.legs.map((leg) => {
    const source = toPublicKey(leg.source, 'source');
    const sourceKey = source.toBase58();
    if (seenSources.has(sourceKey)) {
      throw new SolanaClientError(
        'WRONG_ACCOUNTS',
        'A source token account cannot be delegated twice.',
      );
    }
    seenSources.add(sourceKey);
    const common = {
      source,
      mint: leg.mint,
      owner: params.owner,
      delegate: params.settlementAuthority,
      ...(leg.tokenProgram === undefined ? {} : { tokenProgram: leg.tokenProgram }),
    };
    return leg.type === 'nft'
      ? createClassicNftApprovalInstruction(common)
      : createClassicApproveCheckedInstruction({
          ...common,
          amount: leg.amountBaseUnits,
          decimals: leg.decimals,
        });
  });
}

export function decodeClassicApproveCheckedInstruction(instruction: TransactionInstruction): {
  amount: bigint;
  decimals: number;
} {
  if (!instruction.programId.equals(CLASSIC_TOKEN_PROGRAM_ID)) {
    throw new SolanaClientError('WRONG_PROGRAM', 'Expected the classic SPL Token program.');
  }
  const data = new Uint8Array(instruction.data);
  if (data.length !== 10 || data[0] !== APPROVE_CHECKED_INSTRUCTION) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Expected an SPL Token ApproveChecked instruction.',
    );
  }
  let amount = 0n;
  for (let index = 8; index >= 1; index -= 1) amount = (amount << 8n) | BigInt(data[index]!);
  return { amount, decimals: data[9]! };
}

export function assertClassicTokenProgram(programId: PublicKey): void {
  if (!programId.equals(CLASSIC_TOKEN_PROGRAM_ID)) {
    throw new SolanaClientError(
      'UNSUPPORTED_TOKEN_PROGRAM',
      'Only classic SPL Token is supported.',
    );
  }
}
