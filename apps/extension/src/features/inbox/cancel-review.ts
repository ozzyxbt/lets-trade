import { bytesToBase64 } from '@desk/domain';
import {
  buildReviewedDeskCancelOffer,
  buildReviewedDeskWorkflowTransaction,
} from '@desk/solana-client';
import { z } from 'zod';

import type { ReviewedTransactionCommand } from '../../bridge/reviewed-signing';
import type { ProtocolConfigResponse } from '../../lib/api';
import { loadFinalizedCancelState } from '../compose/finalized-preflight';
import type { VerifiedOfferReview } from '../offers/offer-review';

type CancelWalletBinding = Readonly<{
  tabId: number;
  origin: string;
  routeKey: string;
  targetMint: string;
  address: string;
  chain: 'solana:localnet' | 'solana:devnet';
}>;

const RpcEnvelopeSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    result: z.unknown().optional(),
    error: z.unknown().optional(),
  })
  .passthrough();
const BlockhashSchema = z
  .object({
    context: z.object({ slot: z.number().int().nonnegative().safe() }).passthrough(),
    value: z
      .object({
        blockhash: z.string(),
        lastValidBlockHeight: z.number().int().nonnegative().safe(),
      })
      .strict(),
  })
  .passthrough();

async function latestBlockhash(input: {
  rpcUrl: string;
  minContextSlot: number;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
}) {
  const response = await (input.fetch ?? globalThis.fetch)(input.rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: crypto.randomUUID(),
      method: 'getLatestBlockhash',
      params: [{ commitment: 'finalized', minContextSlot: input.minContextSlot }],
    }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  if (!response.ok) throw new Error(`Solana RPC returned HTTP ${response.status}.`);
  const envelope = RpcEnvelopeSchema.safeParse(await response.json());
  if (!envelope.success || envelope.data.error || envelope.data.result === undefined) {
    throw new Error('Solana RPC returned an invalid latest-blockhash response.');
  }
  return BlockhashSchema.parse(envelope.data.result);
}

export type PreparedCancelReview = Readonly<{
  lastValidBlockHeight: number;
  checkedSlot: number;
  transactionBase64: string;
  reviewedTransaction: ReviewedTransactionCommand;
}>;

/** Exact onchain cancel receipt only; delegate revocation is intentionally separate cleanup. */
export async function prepareCancelReview(input: {
  verified: VerifiedOfferReview;
  config: ProtocolConfigResponse;
  wallet: CancelWalletBinding;
  rpcUrl: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
}): Promise<PreparedCancelReview> {
  if (input.wallet.address !== input.verified.canonical.maker) {
    throw new Error('Only the exact maker account can cancel this offer.');
  }
  if (input.wallet.targetMint !== input.verified.canonical.get[0].mint) {
    throw new Error('Open the offer target asset page before reviewing cancellation.');
  }
  const chain = await loadFinalizedCancelState({
    rpcUrl: input.rpcUrl,
    config: input.config,
    offer: input.verified.canonical,
    maker: input.wallet.address,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
  });
  const blockhash = await latestBlockhash({
    rpcUrl: input.rpcUrl,
    minContextSlot: chain.checkedSlot,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
  });
  const reviewed = await buildReviewedDeskCancelOffer({
    programId: input.config.programId,
    expectedClusterGenesisHash: input.config.clusterGenesisHash,
    canonicalOffer: input.verified.canonicalBytes,
    maker: input.wallet.address,
  });
  const built = buildReviewedDeskWorkflowTransaction(reviewed, blockhash.value.blockhash);
  const transactionBase64 = bytesToBase64(built.built.serializedTransaction);
  return {
    checkedSlot: chain.checkedSlot,
    lastValidBlockHeight: blockhash.value.lastValidBlockHeight,
    transactionBase64,
    reviewedTransaction: {
      type: 'SIGN_REVIEWED_TRANSACTION',
      ...input.wallet,
      walletId: 'standard:phantom',
      transactionBase64,
      transactionKind: 'legacy',
      timeoutMs: input.timeoutMs ?? 60_000,
      review: {
        action: 'cancel',
        payer: input.wallet.address,
        recentBlockhash: blockhash.value.blockhash,
        programId: input.config.programId,
        expectedClusterGenesisHash: input.config.clusterGenesisHash,
        canonicalOfferBase64: input.verified.detail.canonicalBytesBase64,
      },
    },
  };
}
