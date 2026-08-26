import {
  bytesEqual,
  decodeCanonicalOffer,
  hashCanonicalOffer,
  type CanonicalOffer,
} from '@desk/domain';
import type { PublicKey, PublicKeyInitData, TransactionInstruction } from '@solana/web3.js';

import { CLASSIC_TOKEN_PROGRAM_ID } from './constants.js';
import { createOfferSignatureEnvelope } from './ed25519.js';
import { SolanaClientError } from './errors.js';
import { createCancelOfferInstruction, createInitMakerStateInstruction } from './instructions.js';
import { assertExactInstructionIntent, instructionToExactIntent } from './intent.js';
import {
  buildDeterministicLegacyTransaction,
  validateSignedLegacyTransaction,
  validateUnsignedLegacyTransaction,
  type BuiltUnsignedLegacyTransaction,
} from './legacy.js';
import { deriveSettlementAuthorityPda, toPublicKey } from './pda.js';
import {
  buildClassicDelegationInstructions,
  buildClassicRevokeInstructions,
  type EconomicAmount,
} from './token.js';

export type DeskCreateNftSource = Readonly<{
  source: PublicKeyInitData;
  mint: PublicKeyInitData;
  tokenProgram?: PublicKeyInitData;
}>;

export type DeskCreateUsdcSource = Readonly<{
  source: PublicKeyInitData;
  mint: PublicKeyInitData;
  amountBaseUnits: EconomicAmount;
  decimals: number;
  tokenProgram?: PublicKeyInitData;
}>;

export type BuildReviewedDeskCreateOfferParams = Readonly<{
  programId: PublicKeyInitData;
  expectedClusterGenesisHash: PublicKeyInitData;
  canonicalOffer: Uint8Array;
  maker: PublicKeyInitData;
  makerStateExists: boolean;
  giveNfts: readonly DeskCreateNftSource[];
  usdc?: DeskCreateUsdcSource;
}>;

export type ReviewedDeskCreateOffer = Readonly<{
  kind: 'create';
  payer: PublicKey;
  programId: PublicKey;
  offerHash: Uint8Array;
  offerSigningMessage: Uint8Array;
  canonicalOffer: Uint8Array;
  instructions: readonly TransactionInstruction[];
}>;

export type BuildReviewedDeskCancelOfferParams = Readonly<{
  programId: PublicKeyInitData;
  expectedClusterGenesisHash: PublicKeyInitData;
  canonicalOffer: Uint8Array;
  maker: PublicKeyInitData;
  /** Optional exact sources to revoke atomically after the on-chain cancel receipt. */
  revokeSources?: readonly PublicKeyInitData[];
}>;

export type ReviewedDeskCancelOffer = Readonly<{
  kind: 'cancel';
  payer: PublicKey;
  programId: PublicKey;
  offerHash: Uint8Array;
  canonicalOffer: Uint8Array;
  instructions: readonly TransactionInstruction[];
}>;

function validateWorkflowDomain(
  canonicalOffer: Uint8Array,
  programId: PublicKey,
  expectedClusterGenesisHash: PublicKeyInitData,
  maker: PublicKey,
): CanonicalOffer {
  const offer = decodeCanonicalOffer(canonicalOffer);
  if (!toPublicKey(offer.programId, 'offer programId').equals(programId)) {
    throw new SolanaClientError('DOMAIN_MISMATCH', 'Offer program does not match the workflow.');
  }
  if (
    !toPublicKey(offer.clusterGenesisHash, 'offer cluster genesis hash').equals(
      toPublicKey(expectedClusterGenesisHash, 'expected cluster genesis hash'),
    )
  ) {
    throw new SolanaClientError('DOMAIN_MISMATCH', 'Offer cluster does not match the workflow.');
  }
  if (!toPublicKey(offer.maker, 'offer maker').equals(maker)) {
    throw new SolanaClientError('OWNER_MISMATCH', 'Offer maker does not match the payer.');
  }
  return offer;
}

function assertClassicMint(
  actualMint: PublicKeyInitData,
  expectedMint: string,
  tokenProgram: PublicKeyInitData | undefined,
  label: string,
): void {
  if (
    !toPublicKey(actualMint, `${label} mint`).equals(
      toPublicKey(expectedMint, `${label} offer mint`),
    )
  ) {
    throw new SolanaClientError('WRONG_ACCOUNTS', `${label} mint does not match the offer.`);
  }
  if (
    !toPublicKey(tokenProgram ?? CLASSIC_TOKEN_PROGRAM_ID, `${label} token program`).equals(
      CLASSIC_TOKEN_PROGRAM_ID,
    )
  ) {
    throw new SolanaClientError(
      'UNSUPPORTED_TOKEN_PROGRAM',
      `${label} must use the classic SPL Token program.`,
    );
  }
}

function assertExactInstructionSequence(
  actual: readonly TransactionInstruction[],
  expected: readonly TransactionInstruction[],
): void {
  if (actual.length !== expected.length) {
    throw new SolanaClientError(
      'WRONG_INSTRUCTION_ORDER',
      'Workflow instruction count changed after review.',
    );
  }
  for (let index = 0; index < actual.length; index += 1) {
    assertExactInstructionIntent(actual[index]!, instructionToExactIntent(expected[index]!), index);
  }
}

/**
 * Builds the complete Desk MVP create preparation. Canonical V1 still accepts
 * cash-only offers, but this product-boundary helper deliberately requires a maker NFT.
 */
export async function buildReviewedDeskCreateOffer(
  params: BuildReviewedDeskCreateOfferParams,
): Promise<ReviewedDeskCreateOffer> {
  const canonicalOffer = new Uint8Array(params.canonicalOffer);
  const programId = toPublicKey(params.programId, 'programId');
  const maker = toPublicKey(params.maker, 'maker');
  const offer = validateWorkflowDomain(
    canonicalOffer,
    programId,
    params.expectedClusterGenesisHash,
    maker,
  );
  const nftLegs = offer.give.filter((leg) => leg.type === 'nft');
  if (nftLegs.length === 0) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Desk MVP creation requires at least one maker NFT.',
    );
  }
  if (nftLegs.length !== params.giveNfts.length) {
    throw new SolanaClientError(
      'WRONG_ACCOUNTS',
      'Maker NFT source count does not match the offer.',
    );
  }
  for (let index = 0; index < nftLegs.length; index += 1) {
    const leg = nftLegs[index]!;
    const source = params.giveNfts[index]!;
    assertClassicMint(source.mint, leg.mint, source.tokenProgram, `maker NFT ${index}`);
    if (leg.tokenProgram !== CLASSIC_TOKEN_PROGRAM_ID.toBase58()) {
      throw new SolanaClientError(
        'UNSUPPORTED_TOKEN_PROGRAM',
        `Maker NFT ${index} is not a classic SPL Token NFT.`,
      );
    }
  }
  const usdcLeg = offer.give.find((leg) => leg.type === 'spl_token');
  if ((usdcLeg === undefined) !== (params.usdc === undefined)) {
    throw new SolanaClientError('WRONG_ACCOUNTS', 'Maker USDC source does not match the offer.');
  }
  if (usdcLeg !== undefined && params.usdc !== undefined) {
    assertClassicMint(params.usdc.mint, usdcLeg.mint, params.usdc.tokenProgram, 'maker USDC');
    if (params.usdc.amountBaseUnits.toString() !== usdcLeg.amountBaseUnits) {
      throw new SolanaClientError('WRONG_AMOUNTS', 'Maker USDC approval does not match the offer.');
    }
  }

  const settlementAuthority = deriveSettlementAuthorityPda(programId).address;
  const approvals = buildClassicDelegationInstructions({
    owner: maker,
    settlementAuthority,
    legs: [
      ...params.giveNfts.map((source) => ({
        type: 'nft' as const,
        source: source.source,
        mint: source.mint,
        ...(source.tokenProgram === undefined ? {} : { tokenProgram: source.tokenProgram }),
      })),
      ...(params.usdc === undefined
        ? []
        : [
            {
              type: 'spl_token' as const,
              source: params.usdc.source,
              mint: params.usdc.mint,
              amountBaseUnits: params.usdc.amountBaseUnits,
              decimals: params.usdc.decimals,
              ...(params.usdc.tokenProgram === undefined
                ? {}
                : { tokenProgram: params.usdc.tokenProgram }),
            },
          ]),
    ],
  });
  const instructions = [
    ...(params.makerStateExists ? [] : [createInitMakerStateInstruction({ programId, maker })]),
    ...approvals,
  ];
  const offerHash = await hashCanonicalOffer(offer);
  return {
    kind: 'create',
    payer: maker,
    programId,
    offerHash,
    offerSigningMessage: createOfferSignatureEnvelope(offerHash),
    canonicalOffer,
    instructions,
  };
}

export async function assertReviewedDeskCreateOfferInstructions(
  actual: readonly TransactionInstruction[],
  params: BuildReviewedDeskCreateOfferParams,
): Promise<void> {
  const reviewed = await buildReviewedDeskCreateOffer(params);
  assertExactInstructionSequence(actual, reviewed.instructions);
}

/** Prevents generic message-sign APIs from substituting text or a different offer hash. */
export function assertReviewedOfferSigningMessage(
  actualMessage: Uint8Array,
  reviewed: Pick<ReviewedDeskCreateOffer, 'offerSigningMessage'>,
): void {
  if (!bytesEqual(actualMessage, reviewed.offerSigningMessage)) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Wallet message does not match the reviewed offer-signing envelope.',
    );
  }
}

/** On-chain cancel receipt first; optional exact delegate revokes follow atomically. */
export async function buildReviewedDeskCancelOffer(
  params: BuildReviewedDeskCancelOfferParams,
): Promise<ReviewedDeskCancelOffer> {
  const canonicalOffer = new Uint8Array(params.canonicalOffer);
  const programId = toPublicKey(params.programId, 'programId');
  const maker = toPublicKey(params.maker, 'maker');
  const offer = validateWorkflowDomain(
    canonicalOffer,
    programId,
    params.expectedClusterGenesisHash,
    maker,
  );
  const offerHash = await hashCanonicalOffer(offer);
  const revokes =
    params.revokeSources === undefined || params.revokeSources.length === 0
      ? []
      : buildClassicRevokeInstructions({ owner: maker, sources: params.revokeSources });
  return {
    kind: 'cancel',
    payer: maker,
    programId,
    offerHash,
    canonicalOffer,
    instructions: [createCancelOfferInstruction({ programId, maker, offerHash }), ...revokes],
  };
}

export async function assertReviewedDeskCancelOfferInstructions(
  actual: readonly TransactionInstruction[],
  params: BuildReviewedDeskCancelOfferParams,
): Promise<void> {
  const reviewed = await buildReviewedDeskCancelOffer(params);
  assertExactInstructionSequence(actual, reviewed.instructions);
}

export type BuiltReviewedDeskWorkflowTransaction<
  T extends ReviewedDeskCreateOffer | ReviewedDeskCancelOffer,
> = Readonly<{
  reviewed: T;
  built: BuiltUnsignedLegacyTransaction;
}>;

export function buildReviewedDeskWorkflowTransaction<
  T extends ReviewedDeskCreateOffer | ReviewedDeskCancelOffer,
>(reviewed: T, recentBlockhash: string): BuiltReviewedDeskWorkflowTransaction<T> {
  return {
    reviewed,
    built: buildDeterministicLegacyTransaction({
      payer: reviewed.payer,
      recentBlockhash,
      instructions: reviewed.instructions,
    }),
  };
}

export function validateUnsignedReviewedDeskWorkflowTransaction(
  serializedUnsignedTransaction: Uint8Array,
  reviewed: ReviewedDeskCreateOffer | ReviewedDeskCancelOffer,
  recentBlockhash: string,
): void {
  validateUnsignedLegacyTransaction(serializedUnsignedTransaction, {
    payer: reviewed.payer,
    recentBlockhash,
    instructions: reviewed.instructions,
  });
}

export function validateSignedReviewedDeskWorkflowTransaction(
  serializedSignedTransaction: Uint8Array,
  reviewed: ReviewedDeskCreateOffer | ReviewedDeskCancelOffer,
  recentBlockhash: string,
): void {
  validateSignedLegacyTransaction(serializedSignedTransaction, {
    payer: reviewed.payer,
    recentBlockhash,
    instructions: reviewed.instructions,
  });
}
