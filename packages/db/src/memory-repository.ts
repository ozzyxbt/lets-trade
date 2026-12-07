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
  OfferStatus,
  OfferStatusProjection,
  SignedIntentReplay,
  SignedWriteResult,
  StoredAsset,
  StoredAssetPreference,
  StoredCancelObservation,
  StoredOffer,
  StoredOfferAttempt,
} from './models.js';
import { indexedEventKey } from './models.js';
import {
  compareCommitment,
  AssetOwnerConflictError,
  assertPublishableOffer,
  indexedEventEvidenceStrength,
  type DeskRepository,
  IdempotencyConflictError,
  ObservationConflictError,
  OfferReplayConflictError,
  SignedIntentConflictError,
} from './repository.js';

type IdempotencyRecord = CreateOfferIdempotency & { readonly offerHash: string };
type IndexedEventRecord = { event: IndexedChainEvent };
type SignedIntentRecord = SignedIntentReplay & { readonly value: unknown };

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
    lookupTable:
      offer.lookupTable === null
        ? null
        : { address: offer.lookupTable.address, addresses: [...offer.lookupTable.addresses] },
    giveNfts: offer.giveNfts.map((leg) => ({ ...leg })),
    usdc: offer.usdc === null ? null : { ...offer.usdc },
  };
}

function compareOfferOrder(left: StoredOffer, right: StoredOffer): number {
  const created = right.createdAt.localeCompare(left.createdAt);
  return created === 0 ? right.offerHash.localeCompare(left.offerHash) : created;
}

function compareAssetOrder(left: StoredAsset, right: StoredAsset): number {
  const updated = right.updatedAt.localeCompare(left.updatedAt);
  return updated === 0 ? right.mint.localeCompare(left.mint) : updated;
}

function assetComesAfterCursor(asset: StoredAsset, cursor: NonNullable<ListAssetsQuery['cursor']>) {
  return (
    asset.updatedAt < cursor.updatedAt ||
    (asset.updatedAt === cursor.updatedAt && asset.mint < cursor.mint)
  );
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
  readonly assets?: readonly StoredAsset[];
};

/** Deterministic repository used by unit/API inject tests; it makes no chain-validity claims. */
export class MemoryDeskRepository implements DeskRepository {
  readonly #offers = new Map<string, StoredOffer>();
  readonly #creationFingerprints = new Map<string, string>();
  readonly #idempotency = new Map<string, IdempotencyRecord>();
  readonly #events = new Map<string, IndexedEventRecord>();
  readonly #cursors = new Map<string, ChainCursor>();
  readonly #makerStates = new Map<string, { minNonce: string; slot: string | null }>();
  readonly #assets = new Map<string, StoredAsset>();
  readonly #preferences = new Map<string, StoredAssetPreference>();
  readonly #cancelObservations = new Map<string, StoredCancelObservation>();
  readonly #attempts = new Map<string, StoredOfferAttempt>();
  readonly #signedIntents = new Map<string, SignedIntentRecord>();
  readonly #now: () => Date;
  readonly #assetValidationRecords = new Map<string, AssetValidationRecord>();
  #tail: Promise<void> = Promise.resolve();

  public constructor(options: MemoryDeskRepositoryOptions = {}) {
    this.#now = options.now ?? (() => new Date());
    for (const record of options.assetValidationRecords ?? []) {
      this.#assetValidationRecords.set(record.mint, { ...record });
    }
    for (const [maker, nonce] of Object.entries(options.makerMinNonces ?? {})) {
      this.#makerStates.set(maker, { minNonce: nonce, slot: null });
    }
    for (const asset of options.assets ?? []) this.#assets.set(asset.mint, { ...asset });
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
        if (existingIdempotency.offerHash !== input.offerHash) {
          throw new IdempotencyConflictError();
        }
        const replayedOffer = this.#offers.get(existingIdempotency.offerHash);
        if (replayedOffer === undefined) {
          throw new Error('In-memory idempotency record references a missing offer');
        }
        return {
          offer: cloneOffer(replayedOffer),
          replayed: true,
          validationCheckedAt: existingIdempotency.validationCheckedAt ?? replayedOffer.createdAt,
        };
      }

      const existingOffer = this.#offers.get(input.offerHash);
      if (
        existingOffer !== undefined &&
        this.#creationFingerprints.get(input.offerHash) !== idempotency.requestHash
      ) {
        throw new OfferReplayConflictError();
      }
      const nowIso = this.#now().toISOString();
      const offer: StoredOffer =
        existingOffer ??
        cloneOffer({
          ...input,
          lookupTable: input.lookupTable ?? null,
          createdAt: input.createdAt ?? nowIso,
          updatedAt: input.updatedAt ?? nowIso,
        });
      if (existingOffer === undefined) {
        this.#offers.set(offer.offerHash, offer);
        this.#creationFingerprints.set(offer.offerHash, idempotency.requestHash);
        this.#replayOfferEvidence(offer);
      }
      this.#idempotency.set(idempotencyId, {
        ...idempotency,
        offerHash: offer.offerHash,
      });
      return {
        offer: cloneOffer(this.#offers.get(offer.offerHash)!),
        replayed: existingOffer !== undefined,
        validationCheckedAt: idempotency.validationCheckedAt ?? offer.createdAt,
      };
    });
  }

  public async bindCreateOfferReplay(
    binding: CreateOfferReplayBinding,
  ): Promise<CreateOfferResult | null> {
    return this.#exclusive(() => {
      const idempotencyId = `${binding.scope}\u0000${binding.key}`;
      const existing = this.#idempotency.get(idempotencyId);
      if (
        existing !== undefined &&
        new Date(existing.expiresAt).getTime() > this.#now().getTime()
      ) {
        if (
          existing.requestHash !== binding.requestHash ||
          existing.offerHash !== binding.offerHash
        ) {
          throw new IdempotencyConflictError();
        }
        const replayedOffer = this.#offers.get(existing.offerHash);
        if (replayedOffer === undefined) {
          throw new Error('In-memory idempotency record references a missing offer');
        }
        return {
          offer: cloneOffer(replayedOffer),
          replayed: true,
          validationCheckedAt: existing.validationCheckedAt ?? replayedOffer.createdAt,
        };
      }
      if (existing !== undefined) this.#idempotency.delete(idempotencyId);

      const offer = this.#offers.get(binding.offerHash);
      if (offer === undefined) return null;
      if (this.#creationFingerprints.get(binding.offerHash) !== binding.requestHash) {
        throw new OfferReplayConflictError();
      }

      const validationCheckedAt = offer.createdAt;
      this.#idempotency.set(idempotencyId, {
        ...binding,
        validationCheckedAt,
      });
      return {
        offer: cloneOffer(offer),
        replayed: true,
        validationCheckedAt,
      };
    });
  }

  public async getOffer(offerHash: string): Promise<StoredOffer | null> {
    const offer = this.#offers.get(offerHash);
    return offer === undefined ? null : cloneOffer(offer);
  }

  public async getFinalizedSettlementTaker(
    offerHash: string,
    txSignature: string,
  ): Promise<string | null> {
    for (const { event } of this.#events.values()) {
      if (
        event.kind === 'offer_settled_v1' &&
        event.offerHash === offerHash &&
        event.txSignature === txSignature &&
        event.commitment === 'finalized' &&
        event.programIdVerified &&
        event.fillReceiptVerified
      ) {
        return event.taker;
      }
    }
    return null;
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

  public async listInbox(query: ListInboxQuery): Promise<OfferPage> {
    const ownedMints = new Set(
      [...this.#assets.values()]
        .filter((asset) => asset.owner === query.address)
        .map((asset) => asset.mint),
    );
    const matching = [...this.#offers.values()]
      .filter(
        (offer) =>
          (offer.maker === query.address ||
            offer.taker === query.address ||
            (offer.taker === null && ownedMints.has(offer.getMint))) &&
          (query.cursor === undefined || comesAfterCursor(offer, query.cursor)),
      )
      .sort(compareOfferOrder);
    const page = matching.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map(cloneOffer),
      nextCursor:
        matching.length > query.limit && last !== undefined
          ? { createdAt: last.createdAt, offerHash: last.offerHash }
          : null,
    };
  }

  public async getAsset(mint: string): Promise<StoredAsset | null> {
    const asset = this.#assets.get(mint);
    return asset === undefined ? null : { ...asset };
  }

  public async listAssets(query: ListAssetsQuery): Promise<AssetPage> {
    const collectionSet =
      query.collections !== undefined && query.collections.length > 0
        ? new Set(query.collections)
        : null;
    const matching = [...this.#assets.values()]
      .filter(
        (asset) =>
          asset.owner === query.owner &&
          (query.allowlisted === undefined || asset.allowlisted === query.allowlisted) &&
          (collectionSet === null ||
            (asset.collectionVerified &&
              asset.collectionMint !== null &&
              collectionSet.has(asset.collectionMint))) &&
          (query.cursor === undefined || assetComesAfterCursor(asset, query.cursor)),
      )
      .sort(compareAssetOrder);
    const page = matching.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map((asset) => ({ ...asset })),
      nextCursor:
        matching.length > query.limit && last !== undefined
          ? { updatedAt: last.updatedAt, mint: last.mint }
          : null,
    };
  }

  public async listAssetPreferences(owner: string): Promise<readonly StoredAssetPreference[]> {
    return [...this.#preferences.values()]
      .filter((preference) => preference.owner === owner)
      .sort((left, right) => left.mint.localeCompare(right.mint))
      .map((preference) => ({ ...preference }));
  }

  #signedIntentKey(replay: SignedIntentReplay): string {
    return `${replay.action}\u0000${replay.signer}\u0000${replay.nonce}`;
  }

  #existingSignedIntent<T>(replay: SignedIntentReplay): SignedWriteResult<T> | null {
    const existing = this.#signedIntents.get(this.#signedIntentKey(replay));
    if (existing === undefined) return null;
    if (existing.requestHash !== replay.requestHash) throw new SignedIntentConflictError();
    return { value: existing.value as T, replayed: true };
  }

  #rememberSignedIntent(replay: SignedIntentReplay, value: unknown): void {
    this.#signedIntents.set(this.#signedIntentKey(replay), { ...replay, value });
  }

  public async recordCancelObservation(
    observation: NewCancelObservation,
    replay: SignedIntentReplay,
  ): Promise<SignedWriteResult<StoredCancelObservation>> {
    return this.#exclusive(() => {
      const replayed = this.#existingSignedIntent<StoredCancelObservation>(replay);
      if (replayed !== null) return replayed;
      const key = `${observation.offerHash}\u0000${observation.txSignature}`;
      const existing = this.#cancelObservations.get(key);
      if (existing !== undefined) {
        if (existing.maker !== observation.maker) throw new ObservationConflictError();
        this.#rememberSignedIntent(replay, existing);
        return { value: { ...existing }, replayed: true };
      }
      const stored = { ...observation, createdAt: this.#now().toISOString() };
      this.#cancelObservations.set(key, stored);
      this.#rememberSignedIntent(replay, stored);
      return { value: { ...stored }, replayed: false };
    });
  }

  public async recordOfferAttempt(
    attempt: NewOfferAttempt,
    replay: SignedIntentReplay,
  ): Promise<SignedWriteResult<StoredOfferAttempt>> {
    return this.#exclusive(() => {
      const replayed = this.#existingSignedIntent<StoredOfferAttempt>(replay);
      if (replayed !== null) return replayed;
      const existing = this.#attempts.get(attempt.txSignature);
      if (existing !== undefined) {
        if (
          existing.offerHash !== attempt.offerHash ||
          existing.observer !== attempt.observer ||
          existing.state !== attempt.state ||
          existing.errorCode !== attempt.errorCode
        ) {
          throw new ObservationConflictError();
        }
        this.#rememberSignedIntent(replay, existing);
        return { value: { ...existing }, replayed: true };
      }
      const stored: StoredOfferAttempt = {
        ...attempt,
        slot: null,
        commitment: null,
        createdAt: this.#now().toISOString(),
      };
      this.#attempts.set(attempt.txSignature, stored);
      this.#rememberSignedIntent(replay, stored);
      return { value: { ...stored }, replayed: false };
    });
  }

  public async upsertAssetPreference(
    preference: NewAssetPreference,
    replay: SignedIntentReplay,
  ): Promise<SignedWriteResult<StoredAssetPreference>> {
    return this.#exclusive(() => {
      const replayed = this.#existingSignedIntent<StoredAssetPreference>(replay);
      if (replayed !== null) return replayed;
      if (this.#assets.get(preference.mint)?.owner !== preference.owner) {
        throw new AssetOwnerConflictError();
      }
      const stored = { ...preference, updatedAt: this.#now().toISOString() };
      this.#preferences.set(`${preference.owner}\u0000${preference.mint}`, stored);
      this.#rememberSignedIntent(replay, stored);
      return { value: { ...stored }, replayed: false };
    });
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
    return this.#makerStates.get(maker)?.minNonce ?? '0';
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
    this.#applyProjection(event);
    return result;
  }

  #replayOfferEvidence(offer: StoredOffer): void {
    const events = [...this.#events.values()]
      .map(({ event }) => event)
      .filter((event) => 'offerHash' in event && event.offerHash === offer.offerHash)
      .sort((left, right) => {
        if (left.slot !== right.slot) return BigInt(left.slot) < BigInt(right.slot) ? -1 : 1;
        return (
          left.txSignature.localeCompare(right.txSignature) ||
          left.instructionIndex - right.instructionIndex ||
          left.eventIndex - right.eventIndex
        );
      });
    for (const event of events) this.#applyProjection(event);
    const makerState = this.#makerStates.get(offer.maker);
    if (makerState !== undefined && BigInt(offer.nonce) < BigInt(makerState.minNonce)) {
      this.#projectOfferStatus({
        offerHash: offer.offerHash,
        status: 'cancelled',
        reason: 'maker_min_nonce_advanced',
        slot: makerState.slot,
        commitment: 'finalized',
      });
    }
  }

  #applyProjection(event: IndexedChainEvent): void {
    if (!event.programIdVerified) return;

    switch (event.kind) {
      case 'offer_settled_v1': {
        const offer = this.#offers.get(event.offerHash);
        if (offer === undefined) return;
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
        return;
      }
      case 'offer_cancelled_v1':
        if (
          event.commitment === 'finalized' &&
          event.cancelReceiptVerified &&
          this.#offers.get(event.offerHash)?.maker === event.maker
        ) {
          this.#projectOfferStatus({
            offerHash: event.offerHash,
            status: 'cancelled',
            reason: 'onchain_cancel_receipt',
            slot: event.slot,
            commitment: event.commitment,
          });
        }
        return;
      case 'maker_state_initialized_v1':
        if (event.commitment === 'finalized' && event.makerStateVerified) {
          if (!this.#makerStates.has(event.maker)) {
            this.#makerStates.set(event.maker, { minNonce: '0', slot: event.slot });
          }
        }
        return;
      case 'maker_min_nonce_advanced_v1':
        if (event.commitment === 'finalized' && event.makerStateVerified) {
          const previous = this.#makerStates.get(event.maker);
          if (previous === undefined || BigInt(event.minNonce) > BigInt(previous.minNonce)) {
            this.#makerStates.set(event.maker, { minNonce: event.minNonce, slot: event.slot });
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
        return;
      case 'allowlist_updated_v1':
      case 'protocol_initialized_v1':
      case 'protocol_pause_changed_v1':
        return;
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
