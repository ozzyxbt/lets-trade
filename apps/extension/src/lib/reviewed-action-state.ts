import { base64ToBytes, decodeCanonicalOffer } from '@desk/domain';
import {
  deriveAllowlistEntryPda,
  SolanaClientError,
  toPublicKey,
  type AllowlistSelection,
} from '@desk/solana-client';

import type { ReviewedTransactionCommand } from '../bridge/reviewed-signing';
import {
  loadFinalizedAcceptState,
  loadFinalizedCancelState,
  loadFinalizedComposerState,
} from '../features/compose/finalized-preflight';
import type { ProtocolConfigResponse } from './api';

type FinalizedActionStateInput = Readonly<{
  command: ReviewedTransactionCommand;
  config: ProtocolConfigResponse;
  rpcUrl: string;
  minContextSlot?: number;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
}>;

export type FinalizedReviewedActionObservation = Readonly<{
  observedSlot: number;
  chainUnix?: bigint;
}>;

function fail(message: string): never {
  throw new SolanaClientError('INTENT_MISMATCH', message);
}

function sameAllowlist(
  left: Readonly<{ kind: 0 | 1; key: string }>,
  right: AllowlistSelection,
): boolean {
  return left.kind === right.kind && left.key === toPublicKey(right.key).toBase58();
}

function assertOfferStillLive(input: {
  expiryUnix: string;
  nonce: string;
  chainUnix: bigint;
  minNonce: bigint;
}): void {
  if (input.chainUnix >= BigInt(input.expiryUnix)) {
    throw new SolanaClientError(
      'OFFER_EXPIRED',
      'The canonical offer expired before this reviewed maker action.',
    );
  }
  if (input.minNonce > BigInt(input.nonce)) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'The finalized maker nonce invalidated this reviewed offer.',
    );
  }
}

async function assertMakerPreparationState(
  input: FinalizedActionStateInput,
): Promise<FinalizedReviewedActionObservation> {
  const { command } = input;
  if (command.review.action !== 'create_prep' && command.review.action !== 'alt_lifecycle') {
    fail('Expected a reviewed maker preparation action.');
  }
  const review = command.review;
  const offer = decodeCanonicalOffer(base64ToBytes(review.canonicalOfferBase64));
  const giveLegs = offer.give.filter((leg) => leg.type === 'nft');
  const usdcLeg = offer.give.find((leg) => leg.type === 'spl_token');
  const state = await loadFinalizedComposerState({
    rpcUrl: input.rpcUrl,
    config: input.config,
    maker: offer.maker,
    targetMint: offer.get[0].mint,
    giveMints: giveLegs.map((leg) => leg.mint),
    ...(usdcLeg === undefined ? {} : { usdcAmountBaseUnits: usdcLeg.amountBaseUnits }),
    ...(input.minContextSlot === undefined ? {} : { minContextSlot: input.minContextSlot }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
  });
  assertOfferStillLive({
    expiryUnix: offer.expiryUnix,
    nonce: offer.nonce,
    chainUnix: state.chainUnix,
    minNonce: state.minNonce,
  });
  if (state.giveNfts.length !== review.giveNfts.length) {
    fail('Finalized maker NFT source count changed after review.');
  }
  for (let index = 0; index < state.giveNfts.length; index += 1) {
    const observed = state.giveNfts[index]!;
    const reviewed = review.giveNfts[index]!;
    if (observed.mint !== reviewed.mint || observed.source !== reviewed.source) {
      fail(`Finalized maker NFT source ${index} changed after review.`);
    }
    if (review.action === 'alt_lifecycle') {
      const reviewedAltSource = review.giveNfts[index]!;
      if (!sameAllowlist(reviewedAltSource.allowlist, observed.allowlist)) {
        fail(`Finalized maker NFT allowlist ${index} changed after review.`);
      }
    }
  }
  if (
    review.action === 'alt_lifecycle' &&
    !sameAllowlist(review.targetNftAllowlist, state.targetAllowlist)
  ) {
    fail('Finalized target NFT allowlist changed after review.');
  }
  const reviewedUsdc = review.usdc;
  if ((reviewedUsdc === undefined) !== (state.usdc === undefined)) {
    fail('Finalized maker token source presence changed after review.');
  }
  if (
    reviewedUsdc !== undefined &&
    state.usdc !== undefined &&
    (reviewedUsdc.source !== state.usdc.source || reviewedUsdc.mint !== state.usdc.mint)
  ) {
    fail('Finalized maker token source changed after review.');
  }
  if (
    review.action === 'create_prep' &&
    (state.makerStateExists !== review.makerStateExists ||
      (review.usdc !== undefined &&
        state.usdc !== undefined &&
        (review.usdc.amountBaseUnits !== state.usdc.amountBaseUnits ||
          review.usdc.decimals !== state.usdc.decimals)))
  ) {
    fail('Finalized create-preparation state changed after review.');
  }
  return { observedSlot: state.checkedSlot, chainUnix: state.chainUnix };
}

function accountAt(accounts: readonly { pubkey: string }[], index: number, label: string): string {
  const account = accounts[index];
  if (!account) fail(`Reviewed atomic-fill ${label} account is missing.`);
  return account.pubkey;
}

async function assertAtomicFillState(
  input: FinalizedActionStateInput,
): Promise<FinalizedReviewedActionObservation> {
  const { command } = input;
  if (command.review.action !== 'atomic_fill') fail('Expected a reviewed atomic fill.');
  const offer = decodeCanonicalOffer(base64ToBytes(command.review.canonicalOfferBase64));
  const giveLegs = offer.give.filter((leg) => leg.type === 'nft');
  const usdcLeg = offer.give.find((leg) => leg.type === 'spl_token');
  const fill = command.review.instructions.at(-1);
  if (!fill || fill.programId !== command.review.programId) {
    fail('Reviewed atomic-fill instruction is missing or targets another program.');
  }
  const makerSources = {
    giveNfts: giveLegs.map((leg, index) => ({
      mint: leg.mint,
      tokenAccount: accountAt(fill.accounts, 16 + index * 5, `maker NFT ${index} source`),
    })),
    ...(usdcLeg === undefined
      ? {}
      : {
          usdcTokenAccount: accountAt(
            fill.accounts,
            16 + giveLegs.length * 5,
            'maker token source',
          ),
        }),
  };
  const state = await loadFinalizedAcceptState({
    rpcUrl: input.rpcUrl,
    config: input.config,
    offer,
    acceptor: command.address,
    makerSources,
    ...(input.minContextSlot === undefined ? {} : { minContextSlot: input.minContextSlot }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
  });
  if (state.targetSource !== accountAt(fill.accounts, 11, 'target source')) {
    fail('Finalized target NFT source changed after review.');
  }
  const targetAllowlist = deriveAllowlistEntryPda(
    command.review.programId,
    state.targetAllowlist.kind,
    state.targetAllowlist.key,
  ).address.toBase58();
  if (targetAllowlist !== accountAt(fill.accounts, 15, 'target allowlist')) {
    fail('Finalized target NFT allowlist changed after review.');
  }
  if (state.giveNfts.length !== giveLegs.length) {
    fail('Finalized maker NFT state count changed after review.');
  }
  for (let index = 0; index < state.giveNfts.length; index += 1) {
    const observed = state.giveNfts[index]!;
    const allowlist = deriveAllowlistEntryPda(
      command.review.programId,
      observed.allowlist.kind,
      observed.allowlist.key,
    ).address.toBase58();
    if (
      observed.mint !== giveLegs[index]!.mint ||
      observed.source !== accountAt(fill.accounts, 16 + index * 5, `maker NFT ${index} source`) ||
      allowlist !== accountAt(fill.accounts, 20 + index * 5, `maker NFT ${index} allowlist`)
    ) {
      fail(`Finalized maker NFT state ${index} changed after review.`);
    }
  }
  if (
    usdcLeg !== undefined &&
    (state.usdc === undefined ||
      state.usdc.source !==
        accountAt(fill.accounts, 16 + giveLegs.length * 5, 'maker token source') ||
      state.usdc.mint !== usdcLeg.mint ||
      state.usdc.amountBaseUnits !== usdcLeg.amountBaseUnits)
  ) {
    fail('Finalized maker token state changed after review.');
  }
  return { observedSlot: state.checkedSlot, chainUnix: state.chainUnix };
}

/**
 * Re-reads the action's complete fee-bearing authorization state at finalized
 * commitment. This is independent from the page/session and domain gates and
 * must run again before a prompt, after a prompt, and immediately before send.
 */
export async function assertFinalizedReviewedActionState(
  input: FinalizedActionStateInput,
): Promise<FinalizedReviewedActionObservation> {
  switch (input.command.review.action) {
    case 'create_prep':
    case 'alt_lifecycle':
      return assertMakerPreparationState(input);
    case 'cancel': {
      const offer = decodeCanonicalOffer(base64ToBytes(input.command.review.canonicalOfferBase64));
      const result = await loadFinalizedCancelState({
        rpcUrl: input.rpcUrl,
        config: input.config,
        offer,
        maker: input.command.address,
        ...(input.minContextSlot === undefined ? {} : { minContextSlot: input.minContextSlot }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
      });
      return { observedSlot: result.checkedSlot };
    }
    case 'atomic_fill':
      return assertAtomicFillState(input);
  }
}
