import { bytesToBase64 } from '@desk/domain';
import {
  buildDeterministicLegacyTransaction,
  buildReviewedDeskWorkflowTransaction,
  CLASSIC_TOKEN_PROGRAM_ID,
  deserializeFrozenAddressLookupTableLifecyclePlan,
  parseAddressLookupTableLifecycleState,
  reconcileAddressLookupTableLifecycle,
  SolanaClientError,
  type AddressLookupTableLifecycleState,
} from '@desk/solana-client';
import { PublicKey } from '@solana/web3.js';
import { z } from 'zod';

import {
  ReviewedTransactionCommandSchema,
  type ReviewedTransactionCommand,
} from '../../bridge/reviewed-signing';
import type { ProtocolConfigResponse } from '../../lib/api';
import { getFinalizedAddressLookupTableObservation } from '../../lib/transaction-rpc';
import type { PreparedOfferDraft } from './offer-draft';

const BlockhashResultSchema = z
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

const RpcEnvelopeSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    result: z.unknown().optional(),
    error: z.unknown().optional(),
  })
  .passthrough();

export type MakerWalletBinding = Readonly<{
  tabId: number;
  origin: string;
  routeKey: string;
  targetMint: string;
  address: string;
  chain: 'solana:localnet' | 'solana:devnet';
}>;

export type PreparedMakerWorkflowReview = Readonly<{
  lastValidBlockHeight: number;
  createPrep: Readonly<{
    reviewedTransaction: ReviewedTransactionCommand;
    wireSize: number;
  }>;
  firstAltStep: Readonly<{
    reviewedTransaction: ReviewedTransactionCommand;
    lifecycleState: AddressLookupTableLifecycleState;
    stepIndex: 0;
    totalSteps: number;
    wireSize: number;
  }>;
}>;

export type PreparedNextAltStepReview =
  | Readonly<{
      kind: 'step';
      reviewedTransaction: ReviewedTransactionCommand;
      lifecycleState: AddressLookupTableLifecycleState;
      stepIndex: number;
      totalSteps: number;
      lastValidBlockHeight: number;
      wireSize: number;
    }>
  | Readonly<{
      kind: 'wait';
      lifecycleState: AddressLookupTableLifecycleState;
      reason: 'finalization' | 'activation';
    }>
  | Readonly<{
      kind: 'ready';
      lifecycleState: AddressLookupTableLifecycleState;
      snapshot: { address: string; addresses: readonly string[] };
    }>;

async function latestBlockhash(input: {
  rpcUrl: string;
  minContextSlot: number;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
}): Promise<z.infer<typeof BlockhashResultSchema>> {
  let url: URL;
  try {
    url = new URL(input.rpcUrl);
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'Solana RPC URL is invalid.', cause);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SolanaClientError('RPC_ERROR', 'Solana RPC URL must use HTTP(S).');
  }
  let response: Response;
  try {
    response = await (input.fetch ?? globalThis.fetch)(url, {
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
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'Solana RPC request failed.', cause);
  }
  if (!response.ok) {
    throw new SolanaClientError('RPC_ERROR', `Solana RPC returned HTTP ${response.status}.`);
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'Solana RPC response is not JSON.', cause);
  }
  const envelope = RpcEnvelopeSchema.safeParse(raw);
  if (!envelope.success || envelope.data.error || envelope.data.result === undefined) {
    throw new SolanaClientError('RPC_ERROR', 'Solana RPC returned an invalid blockhash response.');
  }
  const result = BlockhashResultSchema.parse(envelope.data.result);
  try {
    new PublicKey(result.value.blockhash);
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'Solana RPC returned an invalid blockhash.', cause);
  }
  return result;
}

/**
 * Builds the exact first ALT lifecycle transaction and the exact approval
 * transaction. Later ALT steps always require finalized reconciliation and a
 * fresh blockhash, so this function deliberately cannot pre-sign a sequence.
 */
export async function prepareMakerWorkflowReview(input: {
  prepared: PreparedOfferDraft;
  config: ProtocolConfigResponse;
  wallet: MakerWalletBinding;
  rpcUrl: string;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
}): Promise<PreparedMakerWorkflowReview> {
  if (
    input.wallet.address !== input.prepared.canonical.maker ||
    input.wallet.targetMint !== input.prepared.canonical.get[0].mint ||
    input.config.programId !== input.prepared.canonical.programId ||
    input.config.clusterGenesisHash !== input.prepared.canonical.clusterGenesisHash
  ) {
    throw new Error('Maker workflow wallet, page, program, or cluster binding changed.');
  }
  const recentSlot = Number(BigInt(input.prepared.lookupTablePlan.recentSlot));
  if (!Number.isSafeInteger(recentSlot)) {
    throw new Error('Finalized ALT planning slot is not safe for the RPC request.');
  }
  const blockhash = await latestBlockhash({
    rpcUrl: input.rpcUrl,
    minContextSlot: recentSlot,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
  });
  const tokenProgram = CLASSIC_TOKEN_PROGRAM_ID.toBase58();
  const common = {
    type: 'SIGN_REVIEWED_TRANSACTION' as const,
    ...input.wallet,
    walletId: 'standard:phantom' as const,
    transactionKind: 'legacy' as const,
    timeoutMs: 60_000,
  };

  const create = buildReviewedDeskWorkflowTransaction(
    input.prepared.reviewedCreate,
    blockhash.value.blockhash,
  );
  const createTransactionBase64 = bytesToBase64(create.built.serializedTransaction);
  const createPrep = ReviewedTransactionCommandSchema.parse({
    ...common,
    transactionBase64: createTransactionBase64,
    review: {
      action: 'create_prep',
      payer: input.wallet.address,
      recentBlockhash: blockhash.value.blockhash,
      expectedClusterGenesisHash: input.config.clusterGenesisHash,
      programId: input.config.programId,
      canonicalOfferBase64: input.prepared.canonicalBytesBase64,
      makerStateExists: input.prepared.makerStateExists,
      giveNfts: input.prepared.giveNfts.map(({ source, mint }) => ({
        source,
        mint,
        tokenProgram,
      })),
      ...(input.prepared.usdc === undefined
        ? {}
        : {
            usdc: {
              source: input.prepared.usdc.source,
              mint: input.prepared.usdc.mint,
              amountBaseUnits: input.prepared.usdc.amountBaseUnits,
              decimals: input.prepared.usdc.decimals,
              tokenProgram,
            },
          }),
    },
  });

  const plan = deserializeFrozenAddressLookupTableLifecyclePlan(input.prepared.lookupTablePlan);
  const firstStep = plan.steps[0];
  if (!firstStep || firstStep.kind !== 'create') {
    throw new Error('Deterministic ALT plan has no create step.');
  }
  const alt = buildDeterministicLegacyTransaction({
    payer: plan.payer,
    recentBlockhash: blockhash.value.blockhash,
    instructions: firstStep.instructions,
  });
  const altTransactionBase64 = bytesToBase64(alt.serializedTransaction);
  const altCommand = ReviewedTransactionCommandSchema.parse({
    ...common,
    transactionBase64: altTransactionBase64,
    review: {
      action: 'alt_lifecycle',
      payer: input.wallet.address,
      recentBlockhash: blockhash.value.blockhash,
      expectedClusterGenesisHash: input.config.clusterGenesisHash,
      programId: input.config.programId,
      canonicalOfferBase64: input.prepared.canonicalBytesBase64,
      targetNftAllowlist: input.prepared.targetAllowlist,
      giveNfts: input.prepared.giveNfts.map(({ source, mint, allowlist }) => ({
        source,
        mint,
        allowlist,
      })),
      ...(input.prepared.usdc === undefined
        ? {}
        : { usdc: { source: input.prepared.usdc.source, mint: input.prepared.usdc.mint } }),
      plan: input.prepared.lookupTablePlan,
      stepIndex: 0,
    },
  });

  return {
    lastValidBlockHeight: blockhash.value.lastValidBlockHeight,
    createPrep: {
      reviewedTransaction: createPrep,
      wireSize: create.built.wireSize,
    },
    firstAltStep: {
      reviewedTransaction: altCommand,
      lifecycleState: input.prepared.lookupTableLifecycle,
      stepIndex: 0,
      totalSteps: plan.steps.length,
      wireSize: alt.wireSize,
    },
  };
}

/**
 * Reconciles the exact persisted ALT plan against finalized RPC before
 * producing one—and only one—fresh next-step transaction. No lifecycle step
 * is advanced from a send response or local UI state.
 */
export async function prepareNextMakerAltStepReview(input: {
  prepared: PreparedOfferDraft;
  config: ProtocolConfigResponse;
  wallet: MakerWalletBinding;
  lifecycleState: AddressLookupTableLifecycleState;
  rpcUrl: string;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
  getAltObservation?: typeof getFinalizedAddressLookupTableObservation;
  getLatestBlockhash?: typeof latestBlockhash;
}): Promise<PreparedNextAltStepReview> {
  if (
    input.wallet.address !== input.prepared.canonical.maker ||
    input.wallet.targetMint !== input.prepared.canonical.get[0].mint ||
    input.config.programId !== input.prepared.canonical.programId ||
    input.config.clusterGenesisHash !== input.prepared.canonical.clusterGenesisHash
  ) {
    throw new Error('Maker workflow wallet, page, program, or cluster binding changed.');
  }
  const lifecycle = parseAddressLookupTableLifecycleState(input.lifecycleState);
  if (
    lifecycle.plan.tableAddress !== input.prepared.lookupTablePlan.tableAddress ||
    lifecycle.plan.authority !== input.prepared.lookupTablePlan.authority ||
    lifecycle.plan.payer !== input.prepared.lookupTablePlan.payer ||
    JSON.stringify(lifecycle.plan.addresses) !==
      JSON.stringify(input.prepared.lookupTablePlan.addresses)
  ) {
    throw new Error('Persisted ALT lifecycle differs from the canonical offer plan.');
  }
  const observation = await (input.getAltObservation ?? getFinalizedAddressLookupTableObservation)({
    rpcUrl: input.rpcUrl,
    tableAddress: lifecycle.plan.tableAddress,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
  });
  const reconciliation = reconcileAddressLookupTableLifecycle(lifecycle, observation);
  if (reconciliation.action.kind === 'ready') {
    return {
      kind: 'ready',
      lifecycleState: reconciliation.state,
      snapshot: {
        address: new PublicKey(reconciliation.action.snapshot.address).toBase58(),
        addresses: reconciliation.action.snapshot.addresses.map((address) =>
          new PublicKey(address).toBase58(),
        ),
      },
    };
  }
  if (reconciliation.action.kind === 'wait_for_activation') {
    return {
      kind: 'wait',
      lifecycleState: reconciliation.state,
      reason: 'activation',
    };
  }
  if (reconciliation.action.kind === 'wait_for_finalization') {
    return {
      kind: 'wait',
      lifecycleState: reconciliation.state,
      reason: 'finalization',
    };
  }

  const blockhash = await (input.getLatestBlockhash ?? latestBlockhash)({
    rpcUrl: input.rpcUrl,
    minContextSlot: observation.observedSlot,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
  });
  const plan = deserializeFrozenAddressLookupTableLifecyclePlan(lifecycle.plan);
  const step = plan.steps[reconciliation.action.stepIndex];
  if (
    step === undefined ||
    step.kind !== reconciliation.action.step.kind ||
    step.expectedAddressCount !== reconciliation.action.step.expectedAddressCount
  ) {
    throw new Error('Finalized ALT reconciliation returned an unexpected plan step.');
  }
  const built = buildDeterministicLegacyTransaction({
    payer: plan.payer,
    recentBlockhash: blockhash.value.blockhash,
    instructions: step.instructions,
  });
  const common = {
    type: 'SIGN_REVIEWED_TRANSACTION' as const,
    ...input.wallet,
    walletId: 'standard:phantom' as const,
    transactionKind: 'legacy' as const,
    timeoutMs: 60_000,
  };
  const reviewedTransaction = ReviewedTransactionCommandSchema.parse({
    ...common,
    transactionBase64: bytesToBase64(built.serializedTransaction),
    review: {
      action: 'alt_lifecycle',
      payer: input.wallet.address,
      recentBlockhash: blockhash.value.blockhash,
      expectedClusterGenesisHash: input.config.clusterGenesisHash,
      programId: input.config.programId,
      canonicalOfferBase64: input.prepared.canonicalBytesBase64,
      targetNftAllowlist: input.prepared.targetAllowlist,
      giveNfts: input.prepared.giveNfts.map(({ source, mint, allowlist }) => ({
        source,
        mint,
        allowlist,
      })),
      ...(input.prepared.usdc === undefined
        ? {}
        : { usdc: { source: input.prepared.usdc.source, mint: input.prepared.usdc.mint } }),
      plan: input.prepared.lookupTablePlan,
      stepIndex: reconciliation.action.stepIndex,
    },
  });
  return {
    kind: 'step',
    reviewedTransaction,
    lifecycleState: reconciliation.state,
    stepIndex: reconciliation.action.stepIndex,
    totalSteps: plan.steps.length,
    lastValidBlockHeight: blockhash.value.lastValidBlockHeight,
    wireSize: built.wireSize,
  };
}
