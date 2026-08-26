import { bytesToBase64, decodeBase58Bytes } from '@desk/domain';
import {
  ComputeBudgetProgram,
  assertOfferCreationAtomicFillLookupSnapshot,
  buildAtomicFillInstructionSequence,
  buildDeterministicV0AtomicFillTransaction,
  createIdempotentAssociatedTokenInstruction,
  deriveAssociatedTokenAddress,
  loadFrozenAddressLookupTableForSigning,
  type AllowlistSelection,
} from '@desk/solana-client';
import { z } from 'zod';

import type { ReviewedTransactionCommand } from '../../bridge/reviewed-signing';
import type { ProtocolConfigResponse } from '../../lib/api';
import {
  loadFinalizedAcceptState,
  type FinalizedAcceptState,
} from '../compose/finalized-preflight';
import type { VerifiedOfferReview } from './offer-review';

const LatestBlockhashResultSchema = z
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

type RuntimeChain = 'solana:localnet' | 'solana:devnet';

export type AtomicFillWalletBinding = Readonly<{
  tabId: number;
  origin: string;
  routeKey: string;
  targetMint: string;
  address: string;
  chain: RuntimeChain;
}>;

export type SerializableInstructionReview = {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  dataBase64: string;
};

export type PreparedAtomicFillReview = Readonly<{
  transactionBase64: string;
  transactionKind: 'versioned';
  lastValidBlockHeight: number;
  reviewedTransaction: ReviewedTransactionCommand;
  chainState: FinalizedAcceptState;
  economics: Readonly<{
    give: readonly { type: 'nft'; mint: string; amount: '1' }[];
    receive: readonly (
      | { type: 'nft'; mint: string; amount: '1' }
      | { type: 'usdc'; mint: string; amountBaseUnits: string; decimals: number }
    )[];
    protocolFeeBaseUnits: '0';
    networkFees: 'unknown_until_simulation';
    atomic: true;
  }>;
  wireSize: number;
}>;

export function assertMvpZeroPriorityFee(value: bigint | undefined): 0n {
  if ((value ?? 0n) !== 0n) {
    throw new Error(
      'Desk P0 requires a zero compute-unit price until an exact SOL fee review exists.',
    );
  }
  return 0n;
}

async function latestFinalizedBlockhash(input: {
  rpcUrl: string;
  minContextSlot: number;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
}): Promise<z.infer<typeof LatestBlockhashResultSchema>> {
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
  return LatestBlockhashResultSchema.parse(envelope.data.result);
}

function instructionReview(instruction: {
  programId: { toBase58(): string };
  keys: readonly {
    pubkey: { toBase58(): string };
    isSigner: boolean;
    isWritable: boolean;
  }[];
  data: Uint8Array;
}): SerializableInstructionReview {
  return {
    programId: instruction.programId.toBase58(),
    accounts: instruction.keys.map((account) => ({
      pubkey: account.pubkey.toBase58(),
      isSigner: account.isSigner,
      isWritable: account.isWritable,
    })),
    dataBase64: bytesToBase64(new Uint8Array(instruction.data)),
  };
}

function exactLookupInputs(chainState: FinalizedAcceptState): {
  targetNftAllowlist: AllowlistSelection;
  giveNfts: readonly { source: string; mint: string; allowlist: AllowlistSelection }[];
  usdc?: { source: string; mint: string };
} {
  return {
    targetNftAllowlist: chainState.targetAllowlist,
    giveNfts: chainState.giveNfts,
    ...(chainState.usdc === undefined
      ? {}
      : { usdc: { source: chainState.usdc.source, mint: chainState.usdc.mint } }),
  };
}

/**
 * Re-reads every economic account at finalized commitment, authenticates the
 * stored frozen ALT, and produces the only version-0 bytes the workflow may
 * simulate and eventually send. The wallet runtime re-validates all fields.
 */
export async function prepareAtomicFillReview(input: {
  verified: VerifiedOfferReview;
  config: ProtocolConfigResponse;
  wallet: AtomicFillWalletBinding;
  rpcUrl: string;
  computeUnitLimit: number;
  computeUnitPriceMicroLamports?: bigint;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
}): Promise<PreparedAtomicFillReview> {
  const { detail, canonical, canonicalBytes, makerSignature } = input.verified;
  if (!detail.lookupTable) {
    throw new Error('This offer has no authenticated frozen lookup-table snapshot.');
  }
  if (input.wallet.targetMint !== canonical.get[0].mint) {
    throw new Error('Active page mint changed before fill preparation.');
  }
  if (
    !Number.isSafeInteger(input.computeUnitLimit) ||
    input.computeUnitLimit <= 0 ||
    input.computeUnitLimit > 1_400_000
  ) {
    throw new Error('Compute unit limit must be a positive value no greater than 1,400,000.');
  }
  const computeUnitPriceMicroLamports = assertMvpZeroPriorityFee(
    input.computeUnitPriceMicroLamports,
  );
  const chainState = await loadFinalizedAcceptState({
    rpcUrl: input.rpcUrl,
    config: input.config,
    offer: canonical,
    acceptor: input.wallet.address,
    makerSources: {
      giveNfts: detail.sourceAccounts.giveNfts,
      ...(detail.sourceAccounts.usdcTokenAccount === undefined
        ? {}
        : { usdcTokenAccount: detail.sourceAccounts.usdcTokenAccount }),
    },
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
  });
  const lookupInputs = exactLookupInputs(chainState);
  await assertOfferCreationAtomicFillLookupSnapshot(detail.lookupTable, {
    programId: input.config.programId,
    expectedClusterGenesisHash: input.config.clusterGenesisHash,
    canonicalOffer: canonicalBytes,
    ...lookupInputs,
  });
  const lookupTable = await loadFrozenAddressLookupTableForSigning({
    rpcUrl: input.rpcUrl,
    snapshot: detail.lookupTable,
    minContextSlot: chainState.checkedSlot,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
  });
  const blockhash = await latestFinalizedBlockhash({
    rpcUrl: input.rpcUrl,
    minContextSlot: Math.max(chainState.checkedSlot, lookupTable.observedSlot),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
  });
  const giveNftLegs = canonical.give.filter((leg) => leg.type === 'nft');
  const accounts = {
    taker: input.wallet.address,
    getNft: {
      source: chainState.targetSource,
      destination: deriveAssociatedTokenAddress({
        owner: canonical.maker,
        mint: canonical.get[0].mint,
      }),
      mint: canonical.get[0].mint,
      allowlist: chainState.targetAllowlist,
    },
    giveNfts: giveNftLegs.map((leg, index) => ({
      source: chainState.giveNfts[index]!.source,
      destination: deriveAssociatedTokenAddress({ owner: input.wallet.address, mint: leg.mint }),
      mint: leg.mint,
      allowlist: chainState.giveNfts[index]!.allowlist,
    })),
    ...(chainState.usdc === undefined
      ? {}
      : {
          usdc: {
            source: chainState.usdc.source,
            destination: deriveAssociatedTokenAddress({
              owner: input.wallet.address,
              mint: chainState.usdc.mint,
            }),
            mint: chainState.usdc.mint,
          },
        }),
  };
  const ataInstructions = [
    createIdempotentAssociatedTokenInstruction({
      payer: input.wallet.address,
      owner: canonical.maker,
      mint: canonical.get[0].mint,
    }),
    ...giveNftLegs.map((leg) =>
      createIdempotentAssociatedTokenInstruction({
        payer: input.wallet.address,
        owner: input.wallet.address,
        mint: leg.mint,
      }),
    ),
    ...(chainState.usdc === undefined
      ? []
      : [
          createIdempotentAssociatedTokenInstruction({
            payer: input.wallet.address,
            owner: input.wallet.address,
            mint: chainState.usdc.mint,
          }),
        ]),
  ];
  const instructions = await buildAtomicFillInstructionSequence({
    programId: input.config.programId,
    expectedClusterGenesisHash: input.config.clusterGenesisHash,
    canonicalOffer: canonicalBytes,
    makerSignature,
    accounts,
    computeBudgetInstructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: input.computeUnitLimit }),
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: computeUnitPriceMicroLamports,
      }),
    ],
    ataInstructions,
  });
  const built = await buildDeterministicV0AtomicFillTransaction({
    payer: input.wallet.address,
    recentBlockhash: blockhash.value.blockhash,
    instructions,
    lookupTable,
    programId: input.config.programId,
    canonicalOffer: canonicalBytes,
    makerSignature,
  });
  const transactionBase64 = bytesToBase64(built.serializedTransaction);
  const review = {
    action: 'atomic_fill' as const,
    payer: input.wallet.address,
    recentBlockhash: blockhash.value.blockhash,
    programId: input.config.programId,
    expectedClusterGenesisHash: input.config.clusterGenesisHash,
    canonicalOfferBase64: detail.canonicalBytesBase64,
    makerSignatureBase64: bytesToBase64(decodeBase58Bytes(detail.makerSignatureBase58, 64)),
    instructions: instructions.map(instructionReview),
    lookupTable: {
      address: detail.lookupTable.address,
      addresses: detail.lookupTable.addresses,
    },
  };
  return {
    transactionBase64,
    transactionKind: 'versioned',
    lastValidBlockHeight: blockhash.value.lastValidBlockHeight,
    reviewedTransaction: {
      type: 'SIGN_REVIEWED_TRANSACTION',
      ...input.wallet,
      walletId: 'standard:phantom',
      transactionBase64,
      transactionKind: 'versioned',
      timeoutMs: input.timeoutMs ?? 60_000,
      review,
    },
    chainState,
    economics: {
      give: [{ type: 'nft', mint: canonical.get[0].mint, amount: '1' }],
      receive: [
        ...giveNftLegs.map((leg) => ({
          type: 'nft' as const,
          mint: leg.mint,
          amount: '1' as const,
        })),
        ...(chainState.usdc === undefined
          ? []
          : [
              {
                type: 'usdc' as const,
                mint: chainState.usdc.mint,
                amountBaseUnits: chainState.usdc.amountBaseUnits,
                decimals: chainState.usdc.decimals,
              },
            ]),
      ],
      protocolFeeBaseUnits: '0',
      networkFees: 'unknown_until_simulation',
      atomic: true,
    },
    wireSize: built.wireSize,
  };
}
