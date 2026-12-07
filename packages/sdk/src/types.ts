import type {
  AssetListResponse,
  AssetPreferenceResponse,
  AssetPreferencesResponse,
  CancelObservationResponse,
  CreateOfferResponse,
  DeskApiClient,
  InboxResponse,
  LookupTableSnapshot,
  OfferAttemptResponse,
  OfferDetailResponse,
  OfferListResponse,
  OfferStatus,
  ProtocolConfigResponse,
} from '@desk/api-client';
import type { CanonicalOffer } from '@desk/domain';
import type {
  AllowlistSelection,
  BuiltUnsignedLegacyTransaction,
  BuiltUnsignedV0Transaction,
  ReviewedDeskCancelOffer,
  ReviewedDeskCreateOffer,
  RpcReviewedAddressLookupTable,
} from '@desk/solana-client';
import type {
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
} from '@solana/web3.js';

/**
 * Standard Solana wallet interface compatible with `@solana/wallet-adapter-react`,
 * Wallet Standard, Phantom, Backpack, Solflare, Privy, Dynamic, and custom signers.
 */
export interface DeskWalletAdapter {
  readonly publicKey: PublicKey | null;
  signMessage(message: Uint8Array): Promise<Uint8Array>;
  signTransaction<T extends Transaction | VersionedTransaction>(transaction: T): Promise<T>;
  signAllTransactions?<T extends Transaction | VersionedTransaction>(
    transactions: readonly T[],
  ): Promise<T[]>;
}

/**
 * Verified Solana protocol configuration. Optional when `apiUrl` is provided
 * (auto-fetched from `GET /v1/config`), or supplied directly for contract-only mode.
 */
export type DeskProtocolConfig = Readonly<{
  cluster: 'localnet' | 'devnet';
  clusterGenesisHash: string;
  programId: string;
  usdcMint: string;
  usdcDecimals?: number;
  maxGiveNfts?: number;
  maxOfferTtlSeconds?: number;
  commitment?: 'confirmed' | 'finalized';
}>;

export type DeskSwapClientOptions = Readonly<{
  /** Optional discovery API URL (omit for contract-only standalone usage). */
  apiUrl?: string;
  /** Optional pre-configured API client instance. */
  apiClient?: DeskApiClient;
  /** Solana JSON-RPC endpoint URL. */
  rpcUrl?: string;
  /** Optional pre-configured Solana web3.js Connection instance. */
  connection?: Connection;
  /** Explicit protocol deployment config (required when operating without an API). */
  protocol?: DeskProtocolConfig;
  /** Connected wallet adapter from the host marketplace. */
  wallet?: DeskWalletAdapter | null;
  /** Marketplace slug attached as presentation metadata on created offers (e.g. "my_tcg_vault"). */
  marketplace?: string;
  /**
   * Verified Solana collection / contract addresses owned by this marketplace.
   * When set, asset discovery is strictly scoped so only NFTs from these contracts
   * appear in the marketplace's embedded swap flow.
   */
  collections?: readonly string[];
  /**
   * URL template routing card links back to the host marketplace (e.g.
   * `"https://yourmarketplace.com/cards/{mint}"` or `"/cards/{mint}"`).
   */
  cardUrlTemplate?: string;
  /** Optional custom fetch implementation (useful for SSR or unit tests). */
  fetch?: typeof globalThis.fetch;
}>;

export type OfferEconomicSummary = Readonly<{
  offerHash: string;
  version: 1;
  clusterGenesisHash: string;
  programId: string;
  maker: string;
  taker: string | null;
  getMint: string;
  getTokenProgram: string;
  giveNfts: readonly Readonly<{ mint: string; tokenProgram: string }>[];
  usdc: Readonly<{
    mint: string;
    amountBaseUnits: string;
    formattedAmount: string;
    decimals: number;
  }> | null;
  expiryUnix: string;
  nonce: string;
  feeBps: 0;
  canonical: CanonicalOffer;
}>;

export type GiveNftInput = Readonly<{
  mint: string;
  /** Optional explicit token account. Defaults to the maker's canonical ATA. */
  sourceTokenAccount?: string;
  /** On-chain allowlist proof for this NFT (verified collection or exact mint). */
  allowlist?: AllowlistSelection;
}>;

export type PrepareOfferParams = Readonly<{
  /** Target vaulted collectible NFT mint the maker wants to receive. */
  targetMint: string;
  /** On-chain allowlist proof for the target NFT (defaults to per-mint allowlist). */
  targetAllowlist?: AllowlistSelection;
  /** Maker NFTs offered in exchange (sorted deterministically by raw mint bytes). */
  giveNfts: readonly GiveNftInput[];
  /** Optional maker-funded USDC sweetener in human decimal string (e.g. "25.50") or exact base units. */
  usdcAmount?: string;
  /** Exact u64 base units if you prefer passing raw integers directly instead of `usdcAmount`. */
  usdcAmountBaseUnits?: string;
  /** Optional explicit USDC source token account. Defaults to the maker's canonical ATA. */
  usdcSourceTokenAccount?: string;
  /** Optional taker restriction. Null/omitted creates an owner-bound open offer. */
  taker?: string | null;
  /** Offer duration in seconds from now (defaults to 86400 = 24h). Ignored if `expiryUnix` is set. */
  ttlSeconds?: number;
  /** Explicit i64 Unix timestamp in seconds. */
  expiryUnix?: string;
  /** Maker nonce (u64 decimal string). Defaults to "0" or on-chain `makerState.minNonce`. */
  nonce?: string;
  /** Optional 32-byte hex salt (64 lowercase hex chars). Defaults to CSPRNG. */
  saltHex?: string;
  /** Optional off-chain plain-text note (<= 140 chars, never signed). */
  note?: string;
  /** Optional marketplace page URL (HTTPS) for presentation metadata. */
  pageUrl?: string;
  /** Optional override for whether the maker state PDA already exists on-chain. */
  makerStateExists?: boolean;
}>;

export type CreateOfferOptions = Readonly<{
  /** Skip publishing to the discovery API even if configured (returns signed bundle only). */
  publish?: boolean;
  /** Optional existing frozen lookup table snapshot (skips creating a new per-offer ALT). */
  lookupTable?: LookupTableSnapshot;
  /** Optional idempotency UUIDv4 for API publication. */
  idempotencyKey?: string;
  /** Optional lifecycle progress callback for UI indicators. */
  onProgress?: (stage: CreateOfferStage) => void;
}>;

export type CreateOfferStage =
  | 'preparing'
  | 'approving_tokens'
  | 'creating_lookup_table'
  | 'signing_offer'
  | 'publishing'
  | 'done';

export type PreparedOfferBundle = Readonly<{
  reviewed: ReviewedDeskCreateOffer;
  summary: OfferEconomicSummary;
  canonicalBytes: Uint8Array;
  canonicalBytesBase64: string;
  offerHash: string;
  offerSigningMessage: Uint8Array;
  sourceAccounts: Readonly<{
    giveNfts: readonly Readonly<{ mint: string; tokenAccount: string }>[];
    usdcTokenAccount?: string;
  }>;
  lookupTableAddresses: readonly string[];
  buildApprovalTransaction(recentBlockhash: string): BuiltUnsignedLegacyTransaction;
}>;

export type CreateOfferResult = Readonly<{
  offerHash: string;
  canonicalBytesBase64: string;
  makerSignatureBase58: string;
  approvalTxSignature: string;
  lookupTable: LookupTableSnapshot;
  summary: OfferEconomicSummary;
  published: CreateOfferResponse | null;
}>;

/**
 * Standalone offer payload for contract-only acceptance without a discovery API.
 */
export type StandaloneOfferPayload = Readonly<{
  canonicalBytesBase64: string;
  makerSignatureBase58: string;
  sourceAccounts: Readonly<{
    giveNfts: readonly Readonly<{ mint: string; tokenAccount: string }>[];
    usdcTokenAccount?: string;
  }>;
  lookupTable: LookupTableSnapshot;
}>;

export type AcceptOfferOptions = Readonly<{
  /** Optional explicit allowlist proof for the target NFT (defaults to per-mint allowlist). */
  targetAllowlist?: AllowlistSelection;
  /** Optional explicit allowlist proofs keyed by give NFT mint (defaults to per-mint allowlist). */
  giveAllowlists?: Readonly<Record<string, AllowlistSelection>>;
  /** Optional explicit taker source token account for the target NFT (defaults to canonical ATA). */
  takerTargetTokenAccount?: string;
  /** Optional compute unit limit instruction override (defaults to 300_000). */
  computeUnitLimit?: number;
  /** Optional priority fee in micro-lamports per compute unit. */
  computeUnitPriceMicroLamports?: number;
  /** Skip recording signed attempt observation to the discovery API. */
  recordObservation?: boolean;
  /** Optional lifecycle progress callback for UI indicators. */
  onProgress?: (stage: AcceptOfferStage) => void;
}>;

export type AcceptOfferStage =
  | 'fetching_offer'
  | 'verifying_offer'
  | 'building_transaction'
  | 'simulating'
  | 'signing'
  | 'confirming'
  | 'recording_observation'
  | 'done';

export type BuiltAcceptOfferBundle = Readonly<{
  offerHash: string;
  summary: OfferEconomicSummary;
  built: BuiltUnsignedV0Transaction;
  instructions: readonly TransactionInstruction[];
  lookupTable: RpcReviewedAddressLookupTable;
  recentBlockhash: string;
  lastValidBlockHeight: number;
}>;

export type AcceptOfferResult = Readonly<{
  offerHash: string;
  txSignature: string;
  summary: OfferEconomicSummary;
  observation: OfferAttemptResponse | null;
}>;

export type CancelOfferOptions = Readonly<{
  /** Also atomically revoke maker token delegations for the offer's source accounts. */
  revokeSources?: readonly string[];
  /** Skip recording signed cancel observation to the discovery API. */
  recordObservation?: boolean;
  /** Optional lifecycle progress callback for UI indicators. */
  onProgress?: (stage: CancelOfferStage) => void;
}>;

export type CancelOfferStage =
  | 'building_transaction'
  | 'simulating'
  | 'signing'
  | 'confirming'
  | 'recording_observation'
  | 'done';

export type PreparedCancelBundle = Readonly<{
  reviewed: ReviewedDeskCancelOffer;
  offerHash: string;
  buildTransaction(recentBlockhash: string): BuiltUnsignedLegacyTransaction;
}>;

export type CancelOfferResult = Readonly<{
  offerHash: string;
  txSignature: string;
  observation: CancelObservationResponse | null;
}>;

export type AdvanceMinNonceResult = Readonly<{
  newMinNonce: string;
  txSignature: string;
}>;

export type OfferVerificationResult =
  | Readonly<{ valid: true; summary: OfferEconomicSummary }>
  | Readonly<{ valid: false; reason: string }>;

export type {
  AssetListResponse,
  AssetPreferenceResponse,
  AssetPreferencesResponse,
  CancelObservationResponse,
  CreateOfferResponse,
  InboxResponse,
  LookupTableSnapshot,
  OfferAttemptResponse,
  OfferDetailResponse,
  OfferListResponse,
  OfferStatus,
  ProtocolConfigResponse,
};
