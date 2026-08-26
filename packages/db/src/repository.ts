import type {
  ApplyIndexedEventResult,
  AssetPage,
  AssetValidationRecord,
  ChainCursor,
  CreateOfferIdempotency,
  CreateOfferReplayBinding,
  CreateOfferResult,
  DroppedFillRollback,
  IndexedChainEvent,
  ListAssetsQuery,
  ListInboxQuery,
  ListOffersQuery,
  NewAssetPreference,
  NewCancelObservation,
  NewOfferAttempt,
  NewStoredOffer,
  OfferPage,
  OfferStatusProjection,
  SignedIntentReplay,
  SignedWriteResult,
  StoredAsset,
  StoredAssetPreference,
  StoredCancelObservation,
  StoredOffer,
  StoredOfferAttempt,
} from './models.js';

export class IdempotencyConflictError extends Error {
  public constructor() {
    super('The idempotency key was already used for a different request');
    this.name = 'IdempotencyConflictError';
  }
}

export class OfferReplayConflictError extends Error {
  public constructor() {
    super('The offer hash is already bound to a different creation request');
    this.name = 'OfferReplayConflictError';
  }
}

export class SignedIntentConflictError extends Error {
  public constructor() {
    super('The signed intent nonce was already used for a different request');
    this.name = 'SignedIntentConflictError';
  }
}

export class ObservationConflictError extends Error {
  public constructor() {
    super('The transaction signature is already bound to a different observation');
    this.name = 'ObservationConflictError';
  }
}

export class AssetOwnerConflictError extends Error {
  public constructor() {
    super('The indexed asset owner no longer matches the signed intent');
    this.name = 'AssetOwnerConflictError';
  }
}

export interface DeskRepository {
  checkHealth(): Promise<boolean>;
  createOffer(
    offer: NewStoredOffer,
    idempotency: CreateOfferIdempotency,
  ): Promise<CreateOfferResult>;
  bindCreateOfferReplay(binding: CreateOfferReplayBinding): Promise<CreateOfferResult | null>;
  getOffer(offerHash: string): Promise<StoredOffer | null>;
  getFinalizedSettlementTaker(offerHash: string, txSignature: string): Promise<string | null>;
  listOffers(query: ListOffersQuery): Promise<OfferPage>;
  listInbox(query: ListInboxQuery): Promise<OfferPage>;
  getAsset(mint: string): Promise<StoredAsset | null>;
  listAssets(query: ListAssetsQuery): Promise<AssetPage>;
  listAssetPreferences(owner: string): Promise<readonly StoredAssetPreference[]>;
  recordCancelObservation(
    observation: NewCancelObservation,
    replay: SignedIntentReplay,
  ): Promise<SignedWriteResult<StoredCancelObservation>>;
  recordOfferAttempt(
    attempt: NewOfferAttempt,
    replay: SignedIntentReplay,
  ): Promise<SignedWriteResult<StoredOfferAttempt>>;
  upsertAssetPreference(
    preference: NewAssetPreference,
    replay: SignedIntentReplay,
  ): Promise<SignedWriteResult<StoredAssetPreference>>;
  getAssetValidationRecords(mints: readonly string[]): Promise<readonly AssetValidationRecord[]>;
  getMakerMinNonce(maker: string): Promise<string>;
  projectOfferStatus(projection: OfferStatusProjection): Promise<boolean>;
  revertDroppedFill(rollback: DroppedFillRollback): Promise<boolean>;
  getChainCursor(stream: string): Promise<ChainCursor | null>;
  applyIndexedEvent(event: IndexedChainEvent): Promise<ApplyIndexedEventResult>;
  applyFinalizedBatch(
    stream: string,
    events: readonly IndexedChainEvent[],
    cursor: ChainCursor,
    expectedCursor: ChainCursor,
  ): Promise<readonly ApplyIndexedEventResult[]>;
}

export function compareCommitment(
  left: IndexedChainEvent['commitment'],
  right: IndexedChainEvent['commitment'],
): number {
  const rank = { processed: 0, confirmed: 1, finalized: 2 } as const;
  return rank[left] - rank[right];
}

/** Lets reconciliation strengthen an observation without inventing chain evidence. */
export function indexedEventEvidenceStrength(event: IndexedChainEvent): number {
  if (!event.programIdVerified) return 0;
  switch (event.kind) {
    case 'offer_settled_v1':
      return event.fillReceiptVerified ? 2 : 1;
    case 'offer_cancelled_v1':
      return event.cancelReceiptVerified ? 2 : 1;
    case 'maker_state_initialized_v1':
    case 'maker_min_nonce_advanced_v1':
      return event.makerStateVerified ? 2 : 1;
    case 'allowlist_updated_v1':
      return event.accountVerified ? 2 : 1;
    case 'protocol_initialized_v1':
    case 'protocol_pause_changed_v1':
      return event.configAccountVerified ? 2 : 1;
  }
}

export function assertPublishableOffer(offer: NewStoredOffer): void {
  if (
    offer.status !== 'open' ||
    offer.settlementTxSignature !== null ||
    (offer.statusReason !== null && offer.statusReason.length > 0)
  ) {
    throw new Error('New offers must enter the repository as open without settlement evidence');
  }
}
