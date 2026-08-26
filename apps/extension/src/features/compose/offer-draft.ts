import {
  bytesToBase64,
  bytesToHex,
  decodeCanonicalOffer,
  encodeCanonicalOffer,
  hashCanonicalOffer,
  type CanonicalOffer,
  type CanonicalOfferInput,
} from '@desk/domain';
import {
  CLASSIC_TOKEN_PROGRAM_ID,
  buildReviewedDeskCreateOffer,
  createAddressLookupTableLifecycleState,
  deriveOfferCreationAtomicFillLookupAddresses,
  planFrozenAddressLookupTableLifecycle,
  serializeFrozenAddressLookupTableLifecyclePlan,
  type AddressLookupTableLifecycleState,
  type AllowlistSelection,
  type ReviewedDeskCreateOffer,
  type SerializedFrozenAddressLookupTableLifecyclePlan,
} from '@desk/solana-client';

/** Native local-validator v0/ALT benchmark: N=2 is 1,143 bytes; N=3 is 1,258 (>1,232). */
export const P0_EVIDENCED_MAX_GIVE_NFTS = 2;

export type FinalizedComposerNft = Readonly<{
  mint: string;
  source: string;
  allowlist: AllowlistSelection;
}>;

export type FinalizedComposerUsdc = Readonly<{
  mint: string;
  source: string;
  decimals: number;
  amountBaseUnits: string;
}>;

export type PrepareOfferDraftInput = Readonly<{
  clusterGenesisHash: string;
  programId: string;
  maker: string;
  targetMint: string;
  targetAllowlist: AllowlistSelection;
  makerStateExists: boolean;
  nonce: string;
  saltHex: string;
  expiryUnix: string;
  giveNfts: readonly FinalizedComposerNft[];
  usdc?: FinalizedComposerUsdc;
  recentFinalizedSlot: number;
}>;

export type PreparedOfferDraft = Readonly<{
  canonical: CanonicalOffer;
  canonicalBytes: Uint8Array;
  canonicalBytesBase64: string;
  offerHash: Uint8Array;
  offerHashHex: string;
  makerStateExists: boolean;
  sourceAccounts: {
    giveNfts: readonly { mint: string; tokenAccount: string }[];
    usdcTokenAccount?: string;
  };
  targetAllowlist: AllowlistSelection;
  giveNfts: readonly FinalizedComposerNft[];
  usdc?: FinalizedComposerUsdc;
  reviewedCreate: ReviewedDeskCreateOffer;
  lookupTablePlan: SerializedFrozenAddressLookupTableLifecyclePlan;
  lookupTableLifecycle: AddressLookupTableLifecycleState;
  lookupTableSnapshot: { address: string; addresses: readonly string[] };
}>;

function assertProductShape(input: PrepareOfferDraftInput): void {
  if (input.giveNfts.length === 0) {
    throw new Error('Desk MVP requires at least one allowlisted maker NFT.');
  }
  if (input.giveNfts.length > P0_EVIDENCED_MAX_GIVE_NFTS) {
    throw new Error(
      `This P0 build supports at most ${P0_EVIDENCED_MAX_GIVE_NFTS} maker NFTs per packet.`,
    );
  }
  const mints = [input.targetMint, ...input.giveNfts.map(({ mint }) => mint)];
  if (new Set(mints).size !== mints.length) {
    throw new Error('The target and maker basket cannot contain a duplicate mint.');
  }
  if (new Set(input.giveNfts.map(({ source }) => source)).size !== input.giveNfts.length) {
    throw new Error('Maker NFT source accounts must be unique.');
  }
}

/**
 * Freezes every field shown on the create confirmation into canonical V1 bytes,
 * then derives both the exact approval workflow and maker-provisionable ALT.
 */
export async function prepareOfferDraft(
  input: PrepareOfferDraftInput,
): Promise<PreparedOfferDraft> {
  assertProductShape(input);
  const tokenProgram = CLASSIC_TOKEN_PROGRAM_ID.toBase58();
  const canonicalInput: CanonicalOfferInput = {
    version: 1,
    chain: 'solana',
    clusterGenesisHash: input.clusterGenesisHash,
    programId: input.programId,
    maker: input.maker,
    taker: null,
    get: [{ type: 'nft', mint: input.targetMint, tokenProgram, amount: '1' }],
    give: [
      ...input.giveNfts.map(({ mint }) => ({
        type: 'nft' as const,
        mint,
        tokenProgram,
        amount: '1' as const,
      })),
      ...(input.usdc === undefined
        ? []
        : [
            {
              type: 'spl_token' as const,
              mint: input.usdc.mint,
              amountBaseUnits: input.usdc.amountBaseUnits,
            },
          ]),
    ],
    expiryUnix: input.expiryUnix,
    nonce: input.nonce,
    salt: input.saltHex,
  };
  const canonicalBytes = encodeCanonicalOffer(canonicalInput);
  const canonical = decodeCanonicalOffer(canonicalBytes);
  const sourceByMint = new Map(input.giveNfts.map((nft) => [nft.mint, nft] as const));
  const orderedGiveNfts = canonical.give
    .filter((leg) => leg.type === 'nft')
    .map((leg) => {
      const source = sourceByMint.get(leg.mint);
      if (!source) throw new Error(`Finalized source is missing for ${leg.mint}.`);
      return source;
    });
  const reviewedCreate = await buildReviewedDeskCreateOffer({
    programId: input.programId,
    expectedClusterGenesisHash: input.clusterGenesisHash,
    canonicalOffer: canonicalBytes,
    maker: input.maker,
    makerStateExists: input.makerStateExists,
    giveNfts: orderedGiveNfts.map(({ mint, source }) => ({
      mint,
      source,
      tokenProgram,
    })),
    ...(input.usdc === undefined
      ? {}
      : {
          usdc: {
            mint: input.usdc.mint,
            source: input.usdc.source,
            amountBaseUnits: input.usdc.amountBaseUnits,
            decimals: input.usdc.decimals,
            tokenProgram,
          },
        }),
  });
  const makerKnownAddresses = await deriveOfferCreationAtomicFillLookupAddresses({
    programId: input.programId,
    expectedClusterGenesisHash: input.clusterGenesisHash,
    canonicalOffer: canonicalBytes,
    targetNftAllowlist: input.targetAllowlist,
    giveNfts: orderedGiveNfts,
    ...(input.usdc === undefined
      ? {}
      : { usdc: { mint: input.usdc.mint, source: input.usdc.source } }),
  });
  const runtimePlan = planFrozenAddressLookupTableLifecycle({
    authority: input.maker,
    payer: input.maker,
    recentSlot: input.recentFinalizedSlot,
    makerKnownAddresses,
  });
  const lookupTablePlan = serializeFrozenAddressLookupTableLifecyclePlan(runtimePlan);
  const offerHash = await hashCanonicalOffer(canonical);
  return {
    canonical,
    canonicalBytes,
    canonicalBytesBase64: bytesToBase64(canonicalBytes),
    offerHash,
    offerHashHex: bytesToHex(offerHash),
    makerStateExists: input.makerStateExists,
    sourceAccounts: {
      giveNfts: orderedGiveNfts.map(({ mint, source }) => ({ mint, tokenAccount: source })),
      ...(input.usdc === undefined ? {} : { usdcTokenAccount: input.usdc.source }),
    },
    targetAllowlist: input.targetAllowlist,
    giveNfts: orderedGiveNfts,
    ...(input.usdc === undefined ? {} : { usdc: input.usdc }),
    reviewedCreate,
    lookupTablePlan,
    lookupTableLifecycle: createAddressLookupTableLifecycleState(runtimePlan),
    lookupTableSnapshot: {
      address: runtimePlan.tableAddress.toBase58(),
      addresses: runtimePlan.addresses.map((address) => address.toBase58()),
    },
  };
}

export function randomSaltHex(random = crypto.getRandomValues.bind(crypto)): string {
  return bytesToHex(random(new Uint8Array(32)));
}
