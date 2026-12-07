export const OFFER_STATUSES = [
  'draft',
  'open',
  'fill_pending',
  'accepted',
  'stale',
  'expired',
  'cancelled',
  'settled',
] as const;

export type OfferStatus = (typeof OFFER_STATUSES)[number];
export type ChainCommitment = 'processed' | 'confirmed' | 'finalized';

export type StoredGiveNft = {
  readonly position: number;
  readonly mint: string;
  readonly tokenProgram: string;
  readonly sourceTokenAccount: string;
};

export type StoredUsdc = {
  readonly mint: string;
  /** Canonical unsigned u64 decimal string. */
  readonly amountBaseUnits: string;
  readonly decimals: number;
  readonly sourceTokenAccount: string;
};

/**
 * Frozen Address Lookup Table transport metadata for the exact offer. The
 * ordered address list is security-sensitive: clients authenticate it against
 * finalized chain data before compiling or signing a v0 fill transaction.
 */
export type StoredOfferLookupTable = {
  readonly address: string;
  readonly addresses: readonly string[];
};

export type StoredOffer = {
  readonly offerHash: string;
  readonly version: number;
  readonly chain: 'solana';
  readonly cluster: string;
  readonly clusterGenesisHash: string;
  readonly programId: string;
  readonly maker: string;
  readonly taker: string | null;
  readonly getMint: string;
  readonly getTokenProgram: string;
  readonly canonicalBytes: Uint8Array;
  readonly makerSignature: Uint8Array;
  /** Canonical signed i64 decimal string. */
  readonly expiryUnix: string;
  /** Canonical unsigned u64 decimal string. */
  readonly nonce: string;
  readonly salt: Uint8Array;
  readonly status: OfferStatus;
  readonly statusReason: string | null;
  readonly statusSlot: string | null;
  readonly statusCommitment: ChainCommitment | null;
  readonly settlementTxSignature: string | null;
  readonly note: string | null;
  readonly marketplace: string | null;
  readonly pageUrl: string | null;
  readonly lookupTable: StoredOfferLookupTable | null;
  readonly giveNfts: readonly StoredGiveNft[];
  readonly usdc: StoredUsdc | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type NewStoredOffer = Omit<StoredOffer, 'createdAt' | 'updatedAt' | 'lookupTable'> & {
  /** Optional only for importing pre-ALT legacy rows; new Desk offers set it. */
  readonly lookupTable?: StoredOfferLookupTable | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
};

export type OfferCursor = {
  readonly createdAt: string;
  readonly offerHash: string;
};

export type ListOffersQuery = {
  readonly chain: 'solana';
  readonly mint: string;
  readonly status?: OfferStatus;
  readonly cursor?: OfferCursor;
  readonly limit: number;
};

export type OfferPage = {
  readonly items: readonly StoredOffer[];
  readonly nextCursor: OfferCursor | null;
};

export type ListInboxQuery = {
  readonly address: string;
  readonly cursor?: OfferCursor;
  readonly limit: number;
};

export type StoredAsset = {
  readonly mint: string;
  readonly collectionMint: string | null;
  readonly collectionVerified: boolean;
  readonly standard: string;
  readonly tokenProgram: string;
  readonly metadataJson: unknown | null;
  readonly owner: string | null;
  readonly ownerSlot: string | null;
  readonly capability: string;
  readonly allowlisted: boolean;
  readonly updatedAt: string;
};

export type AssetCursor = { readonly updatedAt: string; readonly mint: string };

export type ListAssetsQuery = {
  readonly owner: string;
  readonly allowlisted?: boolean;
  readonly collections?: readonly string[];
  readonly cursor?: AssetCursor;
  readonly limit: number;
};

export type AssetPage = {
  readonly items: readonly StoredAsset[];
  readonly nextCursor: AssetCursor | null;
};

export type StoredAssetPreference = {
  readonly owner: string;
  readonly mint: string;
  readonly acceptingOffers: boolean;
  readonly signature: string;
  readonly intentNonce: string;
  readonly issuedAtUnix: string;
  readonly expiresAtUnix: string;
  readonly updatedAt: string;
};

export type SignedIntentReplay = {
  readonly action: 'cancel_observation' | 'offer_attempt' | 'asset_preference';
  readonly signer: string;
  readonly nonce: string;
  readonly requestHash: string;
  readonly expiresAt: string;
};

export type NewCancelObservation = {
  readonly offerHash: string;
  readonly maker: string;
  readonly txSignature: string;
  readonly signature: string;
  readonly intentNonce: string;
  readonly issuedAtUnix: string;
  readonly expiresAtUnix: string;
};

export type StoredCancelObservation = NewCancelObservation & { readonly createdAt: string };

export type OfferAttemptState = 'client_submitted' | 'client_failed';

export type NewOfferAttempt = {
  readonly id: string;
  readonly offerHash: string;
  readonly observer: string;
  readonly txSignature: string;
  readonly state: OfferAttemptState;
  readonly errorCode: string | null;
  readonly signature: string;
  readonly intentNonce: string;
  readonly issuedAtUnix: string;
  readonly expiresAtUnix: string;
};

export type StoredOfferAttempt = NewOfferAttempt & {
  readonly slot: string | null;
  readonly commitment: ChainCommitment | null;
  readonly createdAt: string;
};

export type NewAssetPreference = Omit<StoredAssetPreference, 'updatedAt'>;

export type SignedWriteResult<T> = { readonly value: T; readonly replayed: boolean };

export type CreateOfferIdempotency = {
  readonly scope: string;
  readonly key: string;
  readonly requestHash: string;
  readonly expiresAt: string;
  readonly validationCheckedAt?: string;
};

export type CreateOfferResult = {
  readonly offer: StoredOffer;
  readonly replayed: boolean;
  readonly validationCheckedAt: string;
};

export type CreateOfferReplayBinding = CreateOfferIdempotency & {
  readonly offerHash: string;
};

export type ChainCursor = {
  readonly stream: string;
  /** Finalized high-water transaction position supplied by RPC ordering. */
  readonly lastFinalizedSlot: string;
  /** Exact transaction at the high-water position; signatures are opaque, not sortable. */
  readonly lastSignature: string | null;
};

type IndexedEventBase = {
  readonly txSignature: string;
  readonly instructionIndex: number;
  readonly eventIndex: number;
  readonly slot: string;
  readonly commitment: ChainCommitment;
  readonly programIdVerified: boolean;
  readonly observedAt: string;
};

export type IndexedChainEvent =
  | (IndexedEventBase & {
      readonly kind: 'offer_settled_v1';
      readonly offerHash: string;
      readonly maker: string;
      readonly taker: string;
      readonly getMint: string;
      readonly giveMints: readonly string[];
      readonly usdcMint: string;
      readonly usdcAmount: string;
      readonly feeBps: number;
      readonly filledAt: string;
      readonly fillReceiptVerified: boolean;
    })
  | (IndexedEventBase & {
      readonly kind: 'offer_cancelled_v1';
      readonly offerHash: string;
      readonly maker: string;
      readonly cancelledAt: string;
      readonly cancelReceiptVerified: boolean;
    })
  | (IndexedEventBase & {
      readonly kind: 'maker_state_initialized_v1';
      readonly maker: string;
      readonly makerStateVerified: boolean;
    })
  | (IndexedEventBase & {
      readonly kind: 'maker_min_nonce_advanced_v1';
      readonly maker: string;
      readonly previousMinNonce: string;
      readonly minNonce: string;
      readonly makerStateVerified: boolean;
    })
  | (IndexedEventBase & {
      readonly kind: 'allowlist_updated_v1';
      readonly key: string;
      readonly allowlistKind: 'verified_collection' | 'mint';
      readonly capabilities: number;
      readonly active: boolean;
      readonly accountVerified: boolean;
    })
  | (IndexedEventBase & {
      readonly kind: 'protocol_initialized_v1';
      readonly usdcMint: string;
      readonly maxGiveNfts: number;
      readonly feeBps: number;
      readonly configAccountVerified: boolean;
    })
  | (IndexedEventBase & {
      readonly kind: 'protocol_pause_changed_v1';
      readonly paused: boolean;
      readonly configAccountVerified: boolean;
    });

export function indexedEventKey(event: IndexedChainEvent): string {
  return `${event.txSignature}:${event.instructionIndex}:${event.eventIndex}`;
}

export type ApplyIndexedEventResult = 'applied' | 'upgraded' | 'ignored';

export type ProjectableOfferStatus = Exclude<OfferStatus, 'settled'>;

export type OfferStatusProjection = {
  readonly offerHash: string;
  readonly status: ProjectableOfferStatus;
  readonly reason: string | null;
  readonly slot: string | null;
  readonly commitment: ChainCommitment | null;
};

/**
 * Finalized proof that a previously observed confirmed fill did not survive.
 * The repository applies this only when the transaction signature still
 * matches the offer's pending settlement evidence.
 */
export type DroppedFillRollback = {
  readonly offerHash: string;
  readonly txSignature: string;
  readonly finalizedSlot: string;
};

export type AssetValidationRecord = {
  readonly mint: string;
  readonly collectionMint: string | null;
  readonly collectionVerified: boolean;
  readonly standard: string;
  readonly tokenProgram: string;
  readonly capability: string;
  readonly mintAllowlisted: boolean;
  readonly collectionAllowlisted: boolean;
  readonly ownerSlot: string | null;
  readonly onchainSlot: string | null;
};
