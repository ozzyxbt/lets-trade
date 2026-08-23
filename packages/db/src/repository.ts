import type {
  ApplyIndexedEventResult,
  AssetValidationRecord,
  ChainCursor,
  CreateOfferIdempotency,
  CreateOfferResult,
  DroppedFillRollback,
  IndexedChainEvent,
  ListOffersQuery,
  NewStoredOffer,
  OfferPage,
  OfferStatusProjection,
  StoredOffer,
} from './models.js';

export class IdempotencyConflictError extends Error {
  public constructor() {
    super('The idempotency key was already used for a different request');
    this.name = 'IdempotencyConflictError';
  }
}

export interface DeskRepository {
  checkHealth(): Promise<boolean>;
  createOffer(
    offer: NewStoredOffer,
    idempotency: CreateOfferIdempotency,
  ): Promise<CreateOfferResult>;
  getOffer(offerHash: string): Promise<StoredOffer | null>;
  listOffers(query: ListOffersQuery): Promise<OfferPage>;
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
