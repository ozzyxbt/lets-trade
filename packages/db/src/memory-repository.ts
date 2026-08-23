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
  OfferStatus,
  OfferStatusProjection,
  StoredOffer,
} from './models.js';
import { indexedEventKey } from './models.js';
import {
  compareCommitment,
  assertPublishableOffer,
  indexedEventEvidenceStrength,
  type DeskRepository,
  IdempotencyConflictError,
} from './repository.js';

type IdempotencyRecord = CreateOfferIdempotency & { readonly offerHash: string };
type IndexedEventRecord = { event: IndexedChainEvent };

const STATUS_PRECEDENCE: Readonly<Record<OfferStatus, number>> = {
  draft: 0,
  open: 10,
  fill_pending: 20,
  accepted: 30,
  stale: 40,
  expired: 50,
  cancelled: 60,
  settled: 100,
};

function cloneBytes(value: Uint8Array): Uint8Array {
  return value.slice();
}

function cloneOffer(offer: StoredOffer): StoredOffer {
  return {
    ...offer,
    canonicalBytes: cloneBytes(offer.canonicalBytes),
    makerSignature: cloneBytes(offer.makerSignature),
    salt: cloneBytes(offer.salt),
    giveNfts: offer.giveNfts.map((leg) => ({ ...leg })),
    usdc: offer.usdc === null ? null : { ...offer.usdc },
  };
}

function compareOfferOrder(left: StoredOffer, right: StoredOffer): number {
  const created = right.createdAt.localeCompare(left.createdAt);
  return created === 0 ? right.offerHash.localeCompare(left.offerHash) : created;
}

function comesAfterCursor(
  offer: StoredOffer,
  cursor: NonNullable<ListOffersQuery['cursor']>,
): boolean {
  return (
    offer.createdAt < cursor.createdAt ||
    (offer.createdAt === cursor.createdAt && offer.offerHash < cursor.offerHash)
  );
}

function compareCursor(left: ChainCursor, right: ChainCursor): number {
  const slotComparison = BigInt(left.lastFinalizedSlot) - BigInt(right.lastFinalizedSlot);
  return slotComparison < 0n ? -1 : slotComparison > 0n ? 1 : 0;
}

export type MemoryDeskRepositoryOptions = {
  readonly now?: () => Date;
  readonly assetValidationRecords?: readonly AssetValidationRecord[];
  readonly makerMinNonces?: Readonly<Record<string, string>>;
};

/** Deterministic repository used by unit/API inject tests; it makes no chain-validity claims. */
export class MemoryDeskRepository implements DeskRepository {
  readonly #offers = new Map<string, StoredOffer>();
  readonly #idempotency = new Map<string, IdempotencyRecord>();
  readonly #events = new Map<string, IndexedEventRecord>();
  readonly #cursors = new Map<string, ChainCursor>();
  readonly #makerMinNonce = new Map<string, string>();
  readonly #now: () => Date;
  readonly #assetValidationRecords = new Map<string, AssetValidationRecord>();
  #tail: Promise<void> = Promise.resolve();

  public constructor(options: MemoryDeskRepositoryOptions = {}) {
    this.#now = options.now ?? (() => new Date());
    for (const record of options.assetValidationRecords ?? []) {
      this.#assetValidationRecords.set(record.mint, { ...record });
    }
    for (const [maker, nonce] of Object.entries(options.makerMinNonces ?? {})) {
      this.#makerMinNonce.set(maker, nonce);
    }
  }

  async #exclusive<T>(operation: () => T | Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  public async checkHealth(): Promise<boolean> {
    return true;
  }

  public async createOffer(
    input: NewStoredOffer,
    idempotency: CreateOfferIdempotency,
  ): Promise<CreateOfferResult> {
    assertPublishableOffer(input);
    return this.#exclusive(() => {
      const idempotencyId = `${idempotency.scope}\u0000${idempotency.key}`;
      const existingIdempotency = this.#idempotency.get(idempotencyId);
      if (
        existingIdempotency !== undefined &&
        new Date(existingIdempotency.expiresAt).getTime() > this.#now().getTime()
      ) {
        if (existingIdempotency.requestHash !== idempotency.requestHash) {
          throw new IdempotencyConflictError();
        }
        const replayedOffer = this.#offers.get(existingIdempotency.offerHash);
        if (replayedOffer === undefined) {
          throw new Error('In-memory idempotency record references a missing offer');
        }
        return { offer: cloneOffer(replayedOffer), replayed: true };
      }

      const existingOffer = this.#offers.get(input.offerHash);
      const nowIso = this.#now().toISOString();
      const offer: StoredOffer =
        existingOffer ??
        cloneOffer({
          ...input,
          createdAt: input.createdAt ?? nowIso,
          updatedAt: input.updatedAt ?? nowIso,
        });
      if (existingOffer === undefined) this.#offers.set(offer.offerHash, offer);
      this.#idempotency.set(idempotencyId, {
        ...idempotency,
        offerHash: offer.offerHash,
      });
      return { offer: cloneOffer(offer), replayed: existingOffer !== undefined };
    });
  }

  public async getOffer(offerHash: string): Promise<StoredOffer | null> {
    const offer = this.#offers.get(offerHash);
    return offer === undefined ? null : cloneOffer(offer);
  }

  public async listOffers(query: ListOffersQuery): Promise<OfferPage> {
    const matching = [...this.#offers.values()]
      .filter(
        (offer) =>
          offer.chain === query.chain &&
          offer.getMint === query.mint &&
          (query.status === undefined || offer.status === query.status) &&
          (query.cursor === undefined || comesAfterCursor(offer, query.cursor)),
      )
      .sort(compareOfferOrder);
    const page = matching.slice(0, query.limit);
    const hasMore = matching.length > query.limit;
    const last = page.at(-1);
    return {
      items: page.map(cloneOffer),
      nextCursor:
        hasMore && last !== undefined
          ? { createdAt: last.createdAt, offerHash: last.offerHash }
          : null,
    };
  }

  public async getAssetValidationRecords(
    mints: readonly string[],
  ): Promise<readonly AssetValidationRecord[]> {
    return mints.flatMap((mint) => {
      const record = this.#assetValidationRecords.get(mint);
      return record === undefined ? [] : [{ ...record }];
    });
  }

  public async getMakerMinNonce(maker: string): Promise<string> {
    return this.#makerMinNonce.get(maker) ?? '0';
  }

  public async projectOfferStatus(projection: OfferStatusProjection): Promise<boolean> {
    return this.#exclusive(() => this.#projectOfferStatus(projection));
  }

  public async revertDroppedFill(rollback: DroppedFillRollback): Promise<boolean> {
    return this.#exclusive(() => {
      const current = this.#offers.get(rollback.offerHash);
      if (
        current === undefined ||
        (current.status !== 'accepted' && current.status !== 'fill_pending') ||
        current.settlementTxSignature !== rollback.txSignature
      ) {
        return false;
      }
      this.#offers.set(rollback.offerHash, {
        ...current,
        status: 'open',
        statusReason: 'confirmed_fill_dropped',
        statusSlot: rollback.finalizedSlot,
        statusCommitment: 'finalized',
        settlementTxSignature: null,
        updatedAt: this.#now().toISOString(),
      });
      return true;
    });
  }

  #projectOfferStatus(projection: OfferStatusProjection): boolean {
    const current = this.#offers.get(projection.offerHash);
    if (current === undefined || current.status === 'settled') return false;
    if (STATUS_PRECEDENCE[projection.status] < STATUS_PRECEDENCE[current.status]) return false;
    const updated: StoredOffer = {
      ...current,
      status: projection.status,
      statusReason: projection.reason,
      statusSlot: projection.slot,
      statusCommitment: projection.commitment,
      updatedAt: this.#now().toISOString(),
    };
    this.#offers.set(updated.offerHash, updated);
    return true;
  }

  public async getChainCursor(stream: string): Promise<ChainCursor | null> {
    const cursor = this.#cursors.get(stream);
    return cursor === undefined ? null : { ...cursor };
  }

  public async applyIndexedEvent(event: IndexedChainEvent): Promise<ApplyIndexedEventResult> {
    return this.#exclusive(() => this.#applyIndexedEvent(event));
  }

  #applyIndexedEvent(event: IndexedChainEvent): ApplyIndexedEventResult {
    const key = indexedEventKey(event);
    const existing = this.#events.get(key);
    if (existing !== undefined) {
      const commitmentComparison = compareCommitment(event.commitment, existing.event.commitment);
      if (
        commitmentComparison < 0 ||
        (commitmentComparison === 0 &&
          indexedEventEvidenceStrength(event) <= indexedEventEvidenceStrength(existing.event))
      ) {
        return 'ignored';
      }
    }

    const result: ApplyIndexedEventResult = existing === undefined ? 'applied' : 'upgraded';
    this.#events.set(key, { event: { ...event } });
    if (!event.programIdVerified) return result;

    switch (event.kind) {
      case 'offer_settled_v1': {
        const offer = this.#offers.get(event.offerHash);
        if (offer === undefined) return result;
        if (event.commitment === 'finalized' && event.fillReceiptVerified) {
          this.#offers.set(event.offerHash, {
            ...offer,
            status: 'settled',
            statusReason: null,
            statusSlot: event.slot,
            statusCommitment: event.commitment,
            settlementTxSignature: event.txSignature,
            updatedAt: this.#now().toISOString(),
          });
        } else if (event.commitment === 'confirmed') {
          const changed = this.#projectOfferStatus({
            offerHash: event.offerHash,
            status: 'accepted',
            reason: 'awaiting_finalized_fill_receipt',
            slot: event.slot,
            commitment: event.commitment,
          });
          if (changed) {
            const accepted = this.#offers.get(event.offerHash)!;
            this.#offers.set(event.offerHash, {
              ...accepted,
              settlementTxSignature: event.txSignature,
            });
          }
        }
        return result;
      }
      case 'offer_cancelled_v1':
        if (event.commitment === 'finalized' && event.cancelReceiptVerified) {
          this.#projectOfferStatus({
            offerHash: event.offerHash,
            status: 'cancelled',
            reason: 'onchain_cancel_receipt',
            slot: event.slot,
            commitment: event.commitment,
          });
        }
        return result;
      case 'maker_state_initialized_v1':
        if (event.commitment === 'finalized' && event.makerStateVerified) {
          if (!this.#makerMinNonce.has(event.maker)) this.#makerMinNonce.set(event.maker, '0');
        }
        return result;
      case 'maker_min_nonce_advanced_v1':
        if (event.commitment === 'finalized' && event.makerStateVerified) {
          const previous = this.#makerMinNonce.get(event.maker);
          if (previous === undefined || BigInt(event.minNonce) > BigInt(previous)) {
            this.#makerMinNonce.set(event.maker, event.minNonce);
            for (const offer of this.#offers.values()) {
              if (
                offer.maker === event.maker &&
                BigInt(offer.nonce) < BigInt(event.minNonce) &&
                offer.status !== 'settled'
              ) {
                this.#projectOfferStatus({
                  offerHash: offer.offerHash,
                  status: 'cancelled',
                  reason: 'maker_min_nonce_advanced',
                  slot: event.slot,
                  commitment: event.commitment,
                });
              }
            }
          }
        }
        return result;
      case 'allowlist_updated_v1':
      case 'protocol_initialized_v1':
      case 'protocol_pause_changed_v1':
        return result;
    }
  }

  public async applyFinalizedBatch(
    stream: string,
    events: readonly IndexedChainEvent[],
    cursor: ChainCursor,
    expectedCursor: ChainCursor,
  ): Promise<readonly ApplyIndexedEventResult[]> {
    return this.#exclusive(() => {
      if (
        cursor.stream !== stream ||
        expectedCursor.stream !== stream ||
        events.some((event) => event.commitment !== 'finalized')
      ) {
        throw new Error('A finalized batch may contain only finalized events for its stream');
      }
      const current = this.#cursors.get(stream);
      if (
        (current === undefined &&
          (expectedCursor.lastFinalizedSlot !== '0' || expectedCursor.lastSignature !== null)) ||
        (current !== undefined &&
          (current.lastFinalizedSlot !== expectedCursor.lastFinalizedSlot ||
            current.lastSignature !== expectedCursor.lastSignature))
      ) {
        throw new Error('Chain cursor changed while the finalized page was being applied');
      }
      if (current !== undefined && compareCursor(cursor, current) < 0) {
        throw new Error('Chain cursor cannot move backwards');
      }
      const results = events.map((event) => this.#applyIndexedEvent(event));
      this.#cursors.set(stream, { ...cursor });
      return results;
    });
  }
}
