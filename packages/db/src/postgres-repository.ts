import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql as drizzleSql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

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
import {
  chainCursors,
  idempotencyKeys,
  offerGiveNfts,
  offers,
  offerUsdc,
  makerStates,
} from './schema.js';
import * as databaseSchema from './schema.js';
import {
  assertPublishableOffer,
  AssetOwnerConflictError,
  compareCommitment,
  type DeskRepository,
  IdempotencyConflictError,
  indexedEventEvidenceStrength,
  ObservationConflictError,
  OfferReplayConflictError,
  SignedIntentConflictError,
} from './repository.js';

type SqlClient = ReturnType<typeof postgres>;
type ProjectionSql = (
  strings: TemplateStringsArray,
  ...values: (string | number | boolean)[]
) => PromiseLike<unknown>;
type OfferRow = typeof offers.$inferSelect;

type IndexedEventRow = {
  readonly commitment: IndexedChainEvent['commitment'];
  readonly payload_json: IndexedChainEvent;
};

type SignedIntentRow = { readonly request_hash: string; readonly response_json: unknown };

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

function toIso(value: Date): string {
  return value.toISOString();
}

function cursorIsBefore(left: ChainCursor, right: ChainCursor): boolean {
  return BigInt(left.lastFinalizedSlot) < BigInt(right.lastFinalizedSlot);
}

export type PostgresDeskRepositoryOptions = {
  readonly maxConnections?: number;
  readonly idleTimeoutSeconds?: number;
};

/** PostgreSQL implementation. All numeric/u64 columns stay decimal strings at the TS boundary. */
export class PostgresDeskRepository implements DeskRepository {
  readonly #sql: SqlClient;
  readonly #db;

  public constructor(databaseUrl: string, options: PostgresDeskRepositoryOptions = {}) {
    this.#sql = postgres(databaseUrl, {
      max: options.maxConnections ?? 10,
      idle_timeout: options.idleTimeoutSeconds ?? 20,
      prepare: true,
    });
    this.#db = drizzle(this.#sql, { schema: databaseSchema });
  }

  public async close(): Promise<void> {
    await this.#sql.end({ timeout: 5 });
  }

  public async checkHealth(): Promise<boolean> {
    try {
      await this.#sql`select 1 as healthy`;
      return true;
    } catch {
      return false;
    }
  }

  public async createOffer(
    input: NewStoredOffer,
    idempotency: CreateOfferIdempotency,
  ): Promise<CreateOfferResult> {
    assertPublishableOffer(input);
    const result = await this.#db.transaction(async (transaction) => {
      const idempotencyLock = JSON.stringify([idempotency.scope, idempotency.key]);
      await transaction.execute(
        drizzleSql`select pg_advisory_xact_lock(hashtextextended(${idempotencyLock}, 0))`,
      );
      await transaction.execute(
        drizzleSql`select pg_advisory_xact_lock(hashtextextended(${input.maker}, 7))`,
      );
      await transaction.execute(
        drizzleSql`select pg_advisory_xact_lock(hashtextextended(${input.offerHash}, 1))`,
      );

      const existingKeys = await transaction
        .select()
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.scope, idempotency.scope),
            eq(idempotencyKeys.key, idempotency.key),
          ),
        )
        .limit(1);
      const existingKey = existingKeys[0];
      if (existingKey !== undefined && existingKey.expiresAt.getTime() > Date.now()) {
        if (existingKey.requestHash !== idempotency.requestHash) {
          throw new IdempotencyConflictError();
        }
        const response = existingKey.responseJson as {
          readonly offerHash?: unknown;
          readonly validationCheckedAt?: unknown;
        };
        if (typeof response.offerHash !== 'string') {
          throw new Error('Stored idempotency response is malformed');
        }
        if (response.offerHash !== input.offerHash) {
          throw new IdempotencyConflictError();
        }
        const boundOffers = await transaction
          .select({ creationFingerprint: offers.creationFingerprint })
          .from(offers)
          .where(eq(offers.offerHash, input.offerHash))
          .limit(1);
        const boundOffer = boundOffers[0];
        if (boundOffer === undefined) {
          throw new Error('Stored idempotency response references a missing offer');
        }
        if (
          boundOffer.creationFingerprint !== null &&
          boundOffer.creationFingerprint !== idempotency.requestHash
        ) {
          throw new OfferReplayConflictError();
        }
        return {
          offerHash: response.offerHash,
          replayed: true,
          validationCheckedAt:
            typeof response.validationCheckedAt === 'string'
              ? response.validationCheckedAt
              : (idempotency.validationCheckedAt ?? new Date().toISOString()),
        };
      }
      if (existingKey !== undefined) {
        await transaction
          .delete(idempotencyKeys)
          .where(
            and(
              eq(idempotencyKeys.scope, idempotency.scope),
              eq(idempotencyKeys.key, idempotency.key),
            ),
          );
      }

      const existingOffers = await transaction
        .select({
          offerHash: offers.offerHash,
          creationFingerprint: offers.creationFingerprint,
        })
        .from(offers)
        .where(eq(offers.offerHash, input.offerHash))
        .limit(1);
      const replayed = existingOffers.length > 0;
      if (replayed && existingOffers[0]?.creationFingerprint !== idempotency.requestHash) {
        throw new OfferReplayConflictError();
      }
      if (!replayed) {
        const created = input.createdAt === undefined ? undefined : new Date(input.createdAt);
        const updated = input.updatedAt === undefined ? undefined : new Date(input.updatedAt);
        await transaction.insert(offers).values({
          offerHash: input.offerHash,
          version: input.version,
          chain: input.chain,
          cluster: input.cluster,
          clusterGenesisHash: input.clusterGenesisHash,
          programId: input.programId,
          maker: input.maker,
          taker: input.taker,
          getMint: input.getMint,
          getTokenProgram: input.getTokenProgram,
          canonicalBytes: input.canonicalBytes,
          makerSignature: input.makerSignature,
          expiryUnix: input.expiryUnix,
          nonce: input.nonce,
          salt: input.salt,
          status: input.status,
          statusReason: input.statusReason,
          statusSlot: input.statusSlot,
          statusCommitment: input.statusCommitment,
          settlementTxSignature: input.settlementTxSignature,
          note: input.note,
          marketplace: input.marketplace,
          pageUrl: input.pageUrl,
          lookupTableAddress: input.lookupTable?.address ?? null,
          lookupTableAddresses:
            input.lookupTable === undefined || input.lookupTable === null
              ? null
              : [...input.lookupTable.addresses],
          creationFingerprint: idempotency.requestHash,
          ...(created === undefined ? {} : { createdAt: created }),
          ...(updated === undefined ? {} : { updatedAt: updated }),
        });
        if (input.giveNfts.length > 0) {
          await transaction.insert(offerGiveNfts).values(
            input.giveNfts.map((leg) => ({
              offerHash: input.offerHash,
              position: leg.position,
              mint: leg.mint,
              tokenProgram: leg.tokenProgram,
              sourceTokenAccount: leg.sourceTokenAccount,
            })),
          );
        }
        if (input.usdc !== null) {
          await transaction.insert(offerUsdc).values({
            offerHash: input.offerHash,
            mint: input.usdc.mint,
            amountBaseUnits: input.usdc.amountBaseUnits,
            decimals: input.usdc.decimals,
            sourceTokenAccount: input.usdc.sourceTokenAccount,
          });
        }
        // Both writers hold the same locks: an earlier event is visible here, or
        // a later event sees the committed offer. Dedupe can remain unchanged.
        const evidence = await transaction.execute<IndexedEventRow>(drizzleSql`
          select commitment, payload_json from indexed_chain_events
          where payload_json ->> 'offerHash' = ${input.offerHash} and program_id_verified
            and kind in ('offer_settled_v1', 'offer_cancelled_v1')
          order by slot, tx_signature, instruction_index, event_index
        `);
        for (const row of evidence) {
          await this.#applyProjectionSql(
            (strings, ...values) => transaction.execute(drizzleSql(strings, ...values)),
            row.payload_json,
          );
        }
        await transaction.execute(drizzleSql`
          update offers set status = 'cancelled', status_reason = 'maker_min_nonce_advanced',
            status_slot = maker_states.onchain_slot, status_commitment = 'finalized', updated_at = now()
          from maker_states
          where offers.offer_hash = ${input.offerHash} and offers.maker = maker_states.maker
            and offers.nonce < maker_states.min_nonce and offers.status <> 'settled'
        `);
      }

      await transaction.insert(idempotencyKeys).values({
        scope: idempotency.scope,
        key: idempotency.key,
        requestHash: idempotency.requestHash,
        responseHash: input.offerHash,
        responseJson: {
          offerHash: input.offerHash,
          validationCheckedAt: idempotency.validationCheckedAt ?? new Date().toISOString(),
        },
        expiresAt: new Date(idempotency.expiresAt),
      });
      return {
        offerHash: input.offerHash,
        replayed,
        validationCheckedAt: idempotency.validationCheckedAt ?? new Date().toISOString(),
      };
    });

    const stored = await this.getOffer(result.offerHash);
    if (stored === null) throw new Error('Offer disappeared after a committed insert');
    return {
      offer: stored,
      replayed: result.replayed,
      validationCheckedAt: result.validationCheckedAt,
    };
  }

  public async bindCreateOfferReplay(
    binding: CreateOfferReplayBinding,
  ): Promise<CreateOfferResult | null> {
    const result = await this.#db.transaction(async (transaction) => {
      const idempotencyLock = JSON.stringify([binding.scope, binding.key]);
      await transaction.execute(
        drizzleSql`select pg_advisory_xact_lock(hashtextextended(${idempotencyLock}, 0))`,
      );
      await transaction.execute(
        drizzleSql`select pg_advisory_xact_lock(hashtextextended(${binding.offerHash}, 1))`,
      );

      const rows = await transaction
        .select()
        .from(idempotencyKeys)
        .where(and(eq(idempotencyKeys.scope, binding.scope), eq(idempotencyKeys.key, binding.key)))
        .limit(1);
      const existing = rows[0];
      if (existing !== undefined && existing.expiresAt.getTime() > Date.now()) {
        if (existing.requestHash !== binding.requestHash) throw new IdempotencyConflictError();
        const response = existing.responseJson as {
          readonly offerHash?: unknown;
          readonly validationCheckedAt?: unknown;
        };
        if (typeof response.offerHash !== 'string') {
          throw new Error('Stored idempotency response is malformed');
        }
        if (response.offerHash !== binding.offerHash) throw new IdempotencyConflictError();
        const boundOffers = await transaction
          .select({ creationFingerprint: offers.creationFingerprint })
          .from(offers)
          .where(eq(offers.offerHash, binding.offerHash))
          .limit(1);
        const boundOffer = boundOffers[0];
        if (boundOffer === undefined) {
          throw new Error('Stored idempotency response references a missing offer');
        }
        if (
          boundOffer.creationFingerprint !== null &&
          boundOffer.creationFingerprint !== binding.requestHash
        ) {
          throw new OfferReplayConflictError();
        }
        return {
          offerHash: response.offerHash,
          validationCheckedAt:
            typeof response.validationCheckedAt === 'string' ? response.validationCheckedAt : null,
        };
      }
      if (existing !== undefined) {
        await transaction
          .delete(idempotencyKeys)
          .where(
            and(eq(idempotencyKeys.scope, binding.scope), eq(idempotencyKeys.key, binding.key)),
          );
      }

      const offerRows = await transaction
        .select({
          offerHash: offers.offerHash,
          creationFingerprint: offers.creationFingerprint,
          createdAt: offers.createdAt,
        })
        .from(offers)
        .where(eq(offers.offerHash, binding.offerHash))
        .limit(1);
      const offer = offerRows[0];
      if (offer === undefined) return null;
      if (offer.creationFingerprint !== binding.requestHash) {
        throw new OfferReplayConflictError();
      }

      const validationCheckedAt = toIso(offer.createdAt);
      await transaction.insert(idempotencyKeys).values({
        scope: binding.scope,
        key: binding.key,
        requestHash: binding.requestHash,
        responseHash: binding.offerHash,
        responseJson: { offerHash: binding.offerHash, validationCheckedAt },
        expiresAt: new Date(binding.expiresAt),
      });
      return { offerHash: binding.offerHash, validationCheckedAt };
    });
    if (result === null) return null;
    const offer = await this.getOffer(result.offerHash);
    if (offer === null) throw new Error('Stored idempotency response references a missing offer');
    return {
      offer,
      replayed: true,
      validationCheckedAt: result.validationCheckedAt ?? offer.createdAt,
    };
  }

  public async getOffer(offerHash: string): Promise<StoredOffer | null> {
    const rows = await this.#db
      .select()
      .from(offers)
      .where(eq(offers.offerHash, offerHash))
      .limit(1);
    const stored = await this.#loadOffers(rows);
    return stored[0] ?? null;
  }

  public async getFinalizedSettlementTaker(
    offerHash: string,
    txSignature: string,
  ): Promise<string | null> {
    const rows = await this.#sql<{ taker: string | null }[]>`
      select payload_json ->> 'taker' as taker
      from indexed_chain_events
      where tx_signature = ${txSignature}
        and kind = 'offer_settled_v1'
        and commitment = 'finalized'
        and program_id_verified = true
        and payload_json ->> 'offerHash' = ${offerHash}
        and payload_json ->> 'fillReceiptVerified' = 'true'
      limit 1
    `;
    const taker = rows[0]?.taker;
    return typeof taker === 'string' && taker.length > 0 ? taker : null;
  }

  public async listOffers(query: ListOffersQuery): Promise<OfferPage> {
    const conditions = [eq(offers.chain, query.chain), eq(offers.getMint, query.mint)];
    if (query.status !== undefined) conditions.push(eq(offers.status, query.status));
    if (query.cursor !== undefined) {
      const cursorDate = new Date(query.cursor.createdAt);
      conditions.push(
        or(
          lt(offers.createdAt, cursorDate),
          and(eq(offers.createdAt, cursorDate), lt(offers.offerHash, query.cursor.offerHash)),
        )!,
      );
    }
    const rows = await this.#db
      .select()
      .from(offers)
      .where(and(...conditions))
      .orderBy(desc(offers.createdAt), desc(offers.offerHash))
      .limit(query.limit + 1);
    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
    const items = await this.#loadOffers(pageRows);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        hasMore && last !== undefined
          ? { createdAt: last.createdAt, offerHash: last.offerHash }
          : null,
    };
  }

  public async listInbox(query: ListInboxQuery): Promise<OfferPage> {
    const conditions = [
      or(
        eq(offers.maker, query.address),
        eq(offers.taker, query.address),
        and(
          isNull(offers.taker),
          drizzleSql`exists (
            select 1 from assets inbox_asset
            where inbox_asset.mint = ${offers.getMint} and inbox_asset.owner = ${query.address}
          )`,
        ),
      )!,
    ];
    if (query.cursor !== undefined) {
      const cursorDate = new Date(query.cursor.createdAt);
      conditions.push(
        or(
          lt(offers.createdAt, cursorDate),
          and(eq(offers.createdAt, cursorDate), lt(offers.offerHash, query.cursor.offerHash)),
        )!,
      );
    }
    const rows = await this.#db
      .select()
      .from(offers)
      .where(and(...conditions))
      .orderBy(desc(offers.createdAt), desc(offers.offerHash))
      .limit(query.limit + 1);
    const hasMore = rows.length > query.limit;
    const items = await this.#loadOffers(hasMore ? rows.slice(0, query.limit) : rows);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        hasMore && last !== undefined
          ? { createdAt: last.createdAt, offerHash: last.offerHash }
          : null,
    };
  }

  public async getAsset(mint: string): Promise<StoredAsset | null> {
    const page = await this.#queryAssets({ mint, limit: 1 });
    return page[0] ?? null;
  }

  public async listAssets(query: ListAssetsQuery): Promise<AssetPage> {
    const rows = await this.#queryAssets({
      owner: query.owner,
      ...(query.allowlisted === undefined ? {} : { allowlisted: query.allowlisted }),
      ...(query.collections === undefined || query.collections.length === 0
        ? {}
        : { collections: query.collections }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      limit: query.limit + 1,
    });
    const hasMore = rows.length > query.limit;
    const items = hasMore ? rows.slice(0, query.limit) : rows;
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        hasMore && last !== undefined ? { updatedAt: last.updatedAt, mint: last.mint } : null,
    };
  }

  async #queryAssets(query: {
    readonly mint?: string;
    readonly owner?: string;
    readonly allowlisted?: boolean;
    readonly collections?: readonly string[];
    readonly cursor?: { readonly updatedAt: string; readonly mint: string };
    readonly limit: number;
  }): Promise<StoredAsset[]> {
    const collections =
      query.collections !== undefined && query.collections.length > 0
        ? [...query.collections]
        : null;
    const rows = await this.#sql<
      {
        readonly mint: string;
        readonly collection_mint: string | null;
        readonly collection_verified: boolean;
        readonly standard: string;
        readonly token_program: string;
        readonly metadata_json: unknown | null;
        readonly owner: string | null;
        readonly owner_slot: string | null;
        readonly capability: string;
        readonly allowlisted: boolean;
        readonly updated_at: Date;
      }[]
    >`
      select a.mint, a.collection_mint, a.collection_verified, a.standard, a.token_program,
        a.metadata_json, a.owner, a.owner_slot, a.capability, a.updated_at,
        (
          coalesce(m.active and (m.capabilities & 1) = 1, false)
          or coalesce(c.active and (c.capabilities & 1) = 1, false)
        ) as allowlisted
      from assets a
      left join allowlist_assets m on m.key = a.mint and m.kind = 'mint'
      left join allowlist_assets c on c.key = a.collection_mint
        and c.kind = 'verified_collection' and a.collection_verified = true
      where (${query.mint ?? null}::text is null or a.mint = ${query.mint ?? null})
        and (${query.owner ?? null}::text is null or a.owner = ${query.owner ?? null})
        and (
          ${query.allowlisted ?? null}::boolean is null
          or (
            coalesce(m.active and (m.capabilities & 1) = 1, false)
            or coalesce(c.active and (c.capabilities & 1) = 1, false)
          ) = ${query.allowlisted ?? null}
        )
        and (
          ${collections}::text[] is null
          or (a.collection_verified = true and a.collection_mint = any(${collections}::text[]))
        )
        and (
          ${query.cursor?.updatedAt ?? null}::timestamptz is null
          or a.updated_at < ${query.cursor?.updatedAt ?? null}::timestamptz
          or (a.updated_at = ${query.cursor?.updatedAt ?? null}::timestamptz
            and a.mint < ${query.cursor?.mint ?? null})
        )
      order by a.updated_at desc, a.mint desc
      limit ${query.limit}
    `;
    return rows.map((row) => ({
      mint: row.mint,
      collectionMint: row.collection_mint,
      collectionVerified: row.collection_verified,
      standard: row.standard,
      tokenProgram: row.token_program,
      metadataJson: row.metadata_json,
      owner: row.owner,
      ownerSlot: row.owner_slot,
      capability: row.capability,
      allowlisted: row.allowlisted,
      updatedAt: toIso(new Date(row.updated_at)),
    }));
  }

  public async listAssetPreferences(owner: string): Promise<readonly StoredAssetPreference[]> {
    const rows = await this.#db
      .select()
      .from(databaseSchema.assetPreferences)
      .where(
        and(
          eq(databaseSchema.assetPreferences.owner, owner),
          isNotNull(databaseSchema.assetPreferences.intentNonce),
          isNotNull(databaseSchema.assetPreferences.issuedAtUnix),
          isNotNull(databaseSchema.assetPreferences.expiresAtUnix),
        ),
      )
      .orderBy(databaseSchema.assetPreferences.mint);
    return rows.map((row) => {
      if (row.intentNonce === null || row.issuedAtUnix === null || row.expiresAtUnix === null) {
        throw new Error('Signed preference query returned quarantined legacy provenance');
      }
      return {
        owner: row.owner,
        mint: row.mint,
        acceptingOffers: row.acceptingOffers,
        signature: row.signature,
        intentNonce: row.intentNonce,
        issuedAtUnix: row.issuedAtUnix,
        expiresAtUnix: row.expiresAtUnix,
        updatedAt: toIso(row.updatedAt),
      };
    });
  }

  async #findSignedIntent(client: SqlClient, replay: SignedIntentReplay): Promise<unknown | null> {
    const rows = await client<SignedIntentRow[]>`
      select request_hash, response_json from signed_intent_replays
      where action = ${replay.action} and signer = ${replay.signer} and nonce = ${replay.nonce}
      for update
    `;
    const existing = rows[0];
    if (existing === undefined) return null;
    if (existing.request_hash !== replay.requestHash) throw new SignedIntentConflictError();
    return existing.response_json;
  }

  async #saveSignedIntent(
    client: SqlClient,
    replay: SignedIntentReplay,
    response: unknown,
  ): Promise<void> {
    await client`
      insert into signed_intent_replays (
        action, signer, nonce, request_hash, response_json, expires_at, created_at
      ) values (
        ${replay.action}, ${replay.signer}, ${replay.nonce}, ${replay.requestHash},
        ${JSON.stringify(response)}::jsonb, ${replay.expiresAt}::timestamptz, now()
      )
    `;
  }

  public async recordCancelObservation(
    observation: NewCancelObservation,
    replay: SignedIntentReplay,
  ): Promise<SignedWriteResult<StoredCancelObservation>> {
    return this.#sql.begin(async (transaction) => {
      await transaction`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([replay.action, replay.signer, replay.nonce])}, 4))`;
      const replayed = await this.#findSignedIntent(transaction, replay);
      if (replayed !== null) {
        return { value: replayed as StoredCancelObservation, replayed: true };
      }
      const existingRows = await transaction<
        {
          readonly maker: string;
          readonly created_at: Date;
          readonly client_signature: string;
          readonly intent_nonce: string;
          readonly issued_at_unix: string;
          readonly expires_at_unix: string;
        }[]
      >`
        select maker, created_at, client_signature, intent_nonce, issued_at_unix, expires_at_unix
        from cancel_observations
        where offer_hash = ${observation.offerHash} and tx_signature = ${observation.txSignature}
        for update
      `;
      const existing = existingRows[0];
      let value: StoredCancelObservation;
      let naturalReplay = false;
      if (existing !== undefined) {
        if (existing.maker !== observation.maker) throw new ObservationConflictError();
        naturalReplay = true;
        value = {
          ...observation,
          signature: existing.client_signature,
          intentNonce: existing.intent_nonce,
          issuedAtUnix: existing.issued_at_unix,
          expiresAtUnix: existing.expires_at_unix,
          createdAt: toIso(new Date(existing.created_at)),
        };
      } else {
        const rows = await transaction<{ readonly created_at: Date }[]>`
          insert into cancel_observations (
            id, offer_hash, maker, tx_signature, client_signature, intent_nonce,
            issued_at_unix, expires_at_unix, created_at
          ) values (
            ${`${observation.offerHash}:${observation.txSignature}`}, ${observation.offerHash},
            ${observation.maker}, ${observation.txSignature}, ${observation.signature},
            ${observation.intentNonce}, ${observation.issuedAtUnix}, ${observation.expiresAtUnix}, now()
          ) returning created_at
        `;
        value = { ...observation, createdAt: toIso(new Date(rows[0]!.created_at)) };
      }
      await this.#saveSignedIntent(transaction, replay, value);
      return { value, replayed: naturalReplay };
    });
  }

  public async recordOfferAttempt(
    attempt: NewOfferAttempt,
    replay: SignedIntentReplay,
  ): Promise<SignedWriteResult<StoredOfferAttempt>> {
    return this.#sql.begin(async (transaction) => {
      await transaction`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([replay.action, replay.signer, replay.nonce])}, 5))`;
      const replayed = await this.#findSignedIntent(transaction, replay);
      if (replayed !== null) return { value: replayed as StoredOfferAttempt, replayed: true };
      const existingRows = await transaction<
        {
          readonly offer_hash: string;
          readonly observer: string | null;
          readonly state: string;
          readonly error_code: string | null;
          readonly client_signature: string | null;
          readonly intent_nonce: string | null;
          readonly issued_at_unix: string | null;
          readonly expires_at_unix: string | null;
          readonly slot: string | null;
          readonly commitment: IndexedChainEvent['commitment'] | null;
          readonly created_at: Date;
        }[]
      >`
        select offer_hash, observer, state, error_code, client_signature, intent_nonce,
          issued_at_unix, expires_at_unix, slot, commitment, created_at
        from offer_attempts where tx_signature = ${attempt.txSignature} for update
      `;
      const existing = existingRows[0];
      let value: StoredOfferAttempt;
      let naturalReplay = false;
      if (existing !== undefined) {
        if (
          existing.offer_hash !== attempt.offerHash ||
          existing.observer !== attempt.observer ||
          existing.state !== attempt.state ||
          existing.error_code !== attempt.errorCode
        )
          throw new ObservationConflictError();
        if (
          existing.client_signature === null ||
          existing.intent_nonce === null ||
          existing.issued_at_unix === null ||
          existing.expires_at_unix === null
        )
          throw new ObservationConflictError();
        naturalReplay = true;
        value = {
          ...attempt,
          errorCode: existing.error_code,
          signature: existing.client_signature,
          intentNonce: existing.intent_nonce,
          issuedAtUnix: existing.issued_at_unix,
          expiresAtUnix: existing.expires_at_unix,
          slot: existing.slot,
          commitment: existing.commitment,
          createdAt: toIso(new Date(existing.created_at)),
        };
      } else {
        const rows = await transaction<{ readonly created_at: Date }[]>`
          insert into offer_attempts (
            id, offer_hash, tx_signature, state, slot, commitment, error_code, raw_error_json,
            observer, client_signature, intent_nonce, issued_at_unix, expires_at_unix, created_at
          ) values (
            ${attempt.id}, ${attempt.offerHash}, ${attempt.txSignature}, ${attempt.state}, null, null,
            ${attempt.errorCode}, null, ${attempt.observer}, ${attempt.signature},
            ${attempt.intentNonce}, ${attempt.issuedAtUnix}, ${attempt.expiresAtUnix}, now()
          ) returning created_at
        `;
        value = {
          ...attempt,
          slot: null,
          commitment: null,
          createdAt: toIso(new Date(rows[0]!.created_at)),
        };
      }
      await this.#saveSignedIntent(transaction, replay, value);
      return { value, replayed: naturalReplay };
    });
  }

  public async upsertAssetPreference(
    preference: NewAssetPreference,
    replay: SignedIntentReplay,
  ): Promise<SignedWriteResult<StoredAssetPreference>> {
    return this.#sql.begin(async (transaction) => {
      await transaction`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([replay.action, replay.signer, replay.nonce])}, 6))`;
      const replayed = await this.#findSignedIntent(transaction, replay);
      if (replayed !== null) return { value: replayed as StoredAssetPreference, replayed: true };
      const ownerRows = await transaction<{ readonly owner: string | null }[]>`
        select owner from assets where mint = ${preference.mint} for update
      `;
      if (ownerRows[0]?.owner !== preference.owner) throw new AssetOwnerConflictError();
      const rows = await transaction<{ readonly updated_at: Date }[]>`
        insert into asset_preferences (
          owner, mint, accepting_offers, signature, intent_nonce, issued_at_unix,
          expires_at_unix, updated_at
        ) values (
          ${preference.owner}, ${preference.mint}, ${preference.acceptingOffers},
          ${preference.signature}, ${preference.intentNonce}, ${preference.issuedAtUnix},
          ${preference.expiresAtUnix}, now()
        ) on conflict (owner, mint) do update set
          accepting_offers = excluded.accepting_offers, signature = excluded.signature,
          intent_nonce = excluded.intent_nonce, issued_at_unix = excluded.issued_at_unix,
          expires_at_unix = excluded.expires_at_unix, updated_at = now()
        returning updated_at
      `;
      const value = { ...preference, updatedAt: toIso(new Date(rows[0]!.updated_at)) };
      await this.#saveSignedIntent(transaction, replay, value);
      return { value, replayed: false };
    });
  }

  public async getAssetValidationRecords(
    mints: readonly string[],
  ): Promise<readonly AssetValidationRecord[]> {
    if (mints.length === 0) return [];
    const rows = await this.#sql<
      {
        readonly mint: string;
        readonly collection_mint: string | null;
        readonly collection_verified: boolean;
        readonly standard: string;
        readonly token_program: string;
        readonly capability: string;
        readonly mint_allowlisted: boolean;
        readonly collection_allowlisted: boolean;
        readonly owner_slot: string | null;
        readonly onchain_slot: string | null;
      }[]
    >`
      select a.mint, a.collection_mint, a.collection_verified, a.standard,
        a.token_program, a.capability,
        coalesce(m.active and (m.capabilities & 1) = 1, false) as mint_allowlisted,
        coalesce(c.active and (c.capabilities & 1) = 1, false) as collection_allowlisted,
        a.owner_slot,
        greatest(m.onchain_slot, c.onchain_slot) as onchain_slot
      from assets a
      left join allowlist_assets m on m.key = a.mint and m.kind = 'mint'
      left join allowlist_assets c on c.key = a.collection_mint
        and c.kind = 'verified_collection' and a.collection_verified = true
      where a.mint in ${this.#sql(mints)}
    `;
    return rows.map((row) => ({
      mint: row.mint,
      collectionMint: row.collection_mint,
      collectionVerified: row.collection_verified,
      standard: row.standard,
      tokenProgram: row.token_program,
      capability: row.capability,
      mintAllowlisted: row.mint_allowlisted,
      collectionAllowlisted: row.collection_allowlisted,
      ownerSlot: row.owner_slot,
      onchainSlot: row.onchain_slot,
    }));
  }

  public async getMakerMinNonce(maker: string): Promise<string> {
    const rows = await this.#db
      .select({ minNonce: makerStates.minNonce })
      .from(makerStates)
      .where(eq(makerStates.maker, maker))
      .limit(1);
    return rows[0]?.minNonce ?? '0';
  }

  async #loadOffers(rows: readonly OfferRow[]): Promise<StoredOffer[]> {
    if (rows.length === 0) return [];
    const hashes = rows.map((row) => row.offerHash);
    const [nftRows, usdcRows] = await Promise.all([
      this.#db
        .select()
        .from(offerGiveNfts)
        .where(inArray(offerGiveNfts.offerHash, hashes))
        .orderBy(offerGiveNfts.position),
      this.#db.select().from(offerUsdc).where(inArray(offerUsdc.offerHash, hashes)),
    ]);
    const nftsByOffer = new Map<string, typeof nftRows>();
    for (const nft of nftRows) {
      const values = nftsByOffer.get(nft.offerHash) ?? [];
      values.push(nft);
      nftsByOffer.set(nft.offerHash, values);
    }
    const usdcByOffer = new Map(usdcRows.map((row) => [row.offerHash, row]));
    return rows.map((row) => {
      const commitment = row.statusCommitment;
      if (
        commitment !== null &&
        commitment !== 'processed' &&
        commitment !== 'confirmed' &&
        commitment !== 'finalized'
      ) {
        throw new Error(`Invalid stored commitment for offer ${row.offerHash}`);
      }
      const status = row.status as OfferStatus;
      if (!(status in STATUS_PRECEDENCE)) {
        throw new Error(`Invalid stored status for offer ${row.offerHash}`);
      }
      const usdc = usdcByOffer.get(row.offerHash);
      const lookupTable = (() => {
        if (row.lookupTableAddress === null && row.lookupTableAddresses === null) return null;
        if (
          row.lookupTableAddress === null ||
          !Array.isArray(row.lookupTableAddresses) ||
          row.lookupTableAddresses.length < 1 ||
          row.lookupTableAddresses.length > 256 ||
          row.lookupTableAddresses.some((address) => typeof address !== 'string')
        ) {
          throw new Error(`Invalid stored lookup table metadata for offer ${row.offerHash}`);
        }
        const addresses = row.lookupTableAddresses as readonly string[];
        if (new Set(addresses).size !== addresses.length) {
          throw new Error(`Duplicate stored lookup table address for offer ${row.offerHash}`);
        }
        return { address: row.lookupTableAddress, addresses: [...addresses] };
      })();
      return {
        offerHash: row.offerHash,
        version: row.version,
        chain: 'solana',
        cluster: row.cluster,
        clusterGenesisHash: row.clusterGenesisHash,
        programId: row.programId,
        maker: row.maker,
        taker: row.taker,
        getMint: row.getMint,
        getTokenProgram: row.getTokenProgram,
        canonicalBytes: row.canonicalBytes.slice(),
        makerSignature: row.makerSignature.slice(),
        expiryUnix: row.expiryUnix,
        nonce: row.nonce,
        salt: row.salt.slice(),
        status,
        statusReason: row.statusReason,
        statusSlot: row.statusSlot,
        statusCommitment: commitment,
        settlementTxSignature: row.settlementTxSignature,
        note: row.note,
        marketplace:
          row.marketplace !== null && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(row.marketplace)
            ? row.marketplace
            : null,
        pageUrl: row.pageUrl,
        lookupTable,
        giveNfts: (nftsByOffer.get(row.offerHash) ?? []).map((nft) => ({
          position: nft.position,
          mint: nft.mint,
          tokenProgram: nft.tokenProgram,
          sourceTokenAccount: nft.sourceTokenAccount,
        })),
        usdc:
          usdc === undefined
            ? null
            : {
                mint: usdc.mint,
                amountBaseUnits: usdc.amountBaseUnits,
                decimals: usdc.decimals,
                sourceTokenAccount: usdc.sourceTokenAccount,
              },
        createdAt: toIso(row.createdAt),
        updatedAt: toIso(row.updatedAt),
      };
    });
  }

  public async projectOfferStatus(projection: OfferStatusProjection): Promise<boolean> {
    const precedence = STATUS_PRECEDENCE[projection.status];
    const rows = await this.#db
      .update(offers)
      .set({
        status: projection.status,
        statusReason: projection.reason,
        statusSlot: projection.slot,
        statusCommitment: projection.commitment,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(offers.offerHash, projection.offerHash),
          drizzleSql`${offers.status} <> 'settled'`,
          drizzleSql`(case ${offers.status}
            when 'draft' then 0 when 'open' then 10 when 'fill_pending' then 20
            when 'accepted' then 30 when 'stale' then 40 when 'expired' then 50
            when 'cancelled' then 60 when 'settled' then 100 else 1000 end) <= ${precedence}`,
        ),
      )
      .returning({ offerHash: offers.offerHash });
    return rows.length > 0;
  }

  public async revertDroppedFill(rollback: DroppedFillRollback): Promise<boolean> {
    const rows = await this.#db
      .update(offers)
      .set({
        status: 'open',
        statusReason: 'confirmed_fill_dropped',
        statusSlot: rollback.finalizedSlot,
        statusCommitment: 'finalized',
        settlementTxSignature: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(offers.offerHash, rollback.offerHash),
          inArray(offers.status, ['accepted', 'fill_pending']),
          eq(offers.settlementTxSignature, rollback.txSignature),
        ),
      )
      .returning({ offerHash: offers.offerHash });
    return rows.length > 0;
  }

  public async getChainCursor(stream: string): Promise<ChainCursor | null> {
    const rows = await this.#db
      .select()
      .from(chainCursors)
      .where(eq(chainCursors.stream, stream))
      .limit(1);
    const row = rows[0];
    return row === undefined
      ? null
      : {
          stream: row.stream,
          lastFinalizedSlot: row.lastFinalizedSlot,
          lastSignature: row.lastSignature,
        };
  }

  public async applyIndexedEvent(event: IndexedChainEvent): Promise<ApplyIndexedEventResult> {
    return this.#sql.begin(async (transaction) => {
      await this.#lockProjectionTargetsSql(transaction, [event]);
      return this.#applyIndexedEventSql(transaction, event);
    });
  }

  async #lockProjectionTargetsSql(client: SqlClient, events: readonly IndexedChainEvent[]) {
    // Match createOffer's maker-before-offer order. Lock the entire batch in sorted
    // order before projecting anything, so overlapping batches cannot deadlock.
    const makers = new Set<string>();
    const hashes = new Set<string>();
    for (const event of events) {
      if ('maker' in event) makers.add(event.maker);
      if ('offerHash' in event) hashes.add(event.offerHash);
    }
    for (const maker of [...makers].sort()) {
      await client`select pg_advisory_xact_lock(hashtextextended(${maker}, 7))`;
    }
    for (const hash of [...hashes].sort()) {
      await client`select pg_advisory_xact_lock(hashtextextended(${hash}, 1))`;
    }
  }

  async #applyIndexedEventSql(
    client: SqlClient,
    event: IndexedChainEvent,
  ): Promise<ApplyIndexedEventResult> {
    const rows = await client<IndexedEventRow[]>`
      select commitment, payload_json
      from indexed_chain_events
      where tx_signature = ${event.txSignature}
        and instruction_index = ${event.instructionIndex}
        and event_index = ${event.eventIndex}
      for update
    `;
    const existing = rows[0];
    if (existing !== undefined) {
      const commitmentComparison = compareCommitment(event.commitment, existing.commitment);
      if (
        commitmentComparison < 0 ||
        (commitmentComparison === 0 &&
          indexedEventEvidenceStrength(event) <=
            indexedEventEvidenceStrength(existing.payload_json))
      ) {
        return 'ignored';
      }
    }

    await client`
      insert into indexed_chain_events (
        tx_signature, instruction_index, event_index, slot, commitment, kind,
        payload_json, program_id_verified, observed_at, updated_at
      ) values (
        ${event.txSignature}, ${event.instructionIndex}, ${event.eventIndex}, ${event.slot},
        ${event.commitment}, ${event.kind}, ${JSON.stringify(event)}::jsonb, ${event.programIdVerified},
        ${event.observedAt}::timestamptz, now()
      )
      on conflict (tx_signature, instruction_index, event_index) do update set
        slot = excluded.slot,
        commitment = excluded.commitment,
        kind = excluded.kind,
        payload_json = excluded.payload_json,
        program_id_verified = excluded.program_id_verified,
        observed_at = excluded.observed_at,
        updated_at = now()
    `;

    if (event.programIdVerified) {
      await this.#applyProjectionSql(client, event);
    }
    return existing === undefined ? 'applied' : 'upgraded';
  }

  async #applyProjectionSql(client: ProjectionSql, event: IndexedChainEvent): Promise<void> {
    switch (event.kind) {
      case 'offer_settled_v1':
        if (event.commitment === 'finalized' && event.fillReceiptVerified) {
          await client`
            update offers set status = 'settled', status_reason = null,
              status_slot = ${event.slot}, status_commitment = ${event.commitment},
              settlement_tx_signature = ${event.txSignature}, updated_at = now()
            where offer_hash = ${event.offerHash}
          `;
        } else if (event.commitment === 'confirmed') {
          await client`
            update offers set status = 'accepted',
              status_reason = 'awaiting_finalized_fill_receipt', status_slot = ${event.slot},
              status_commitment = ${event.commitment},
              settlement_tx_signature = ${event.txSignature}, updated_at = now()
            where offer_hash = ${event.offerHash}
              and status in ('draft', 'open', 'fill_pending', 'accepted')
          `;
        }
        return;
      case 'offer_cancelled_v1':
        if (event.commitment === 'finalized' && event.cancelReceiptVerified) {
          await client`
            update offers set status = 'cancelled', status_reason = 'onchain_cancel_receipt',
              status_slot = ${event.slot}, status_commitment = ${event.commitment}, updated_at = now()
            where offer_hash = ${event.offerHash} and maker = ${event.maker}
              and status <> 'settled'
          `;
        }
        return;
      case 'maker_state_initialized_v1':
        if (event.commitment === 'finalized' && event.makerStateVerified) {
          await client`
            insert into maker_states (maker, min_nonce, onchain_slot, updated_at)
            values (${event.maker}, 0, ${event.slot}, now())
            on conflict (maker) do nothing
          `;
        }
        return;
      case 'maker_min_nonce_advanced_v1':
        if (event.commitment === 'finalized' && event.makerStateVerified) {
          await client`
            insert into maker_states (maker, min_nonce, onchain_slot, updated_at)
            values (${event.maker}, ${event.minNonce}, ${event.slot}, now())
            on conflict (maker) do update set min_nonce = excluded.min_nonce,
              onchain_slot = excluded.onchain_slot, updated_at = now()
            where maker_states.min_nonce < excluded.min_nonce
          `;
          await client`
            update offers set status = 'cancelled', status_reason = 'maker_min_nonce_advanced',
              status_slot = ${event.slot}, status_commitment = ${event.commitment}, updated_at = now()
            where maker = ${event.maker} and nonce < ${event.minNonce} and status <> 'settled'
          `;
        }
        return;
      case 'allowlist_updated_v1':
        if (event.commitment === 'finalized' && event.accountVerified) {
          await client`
            insert into allowlist_assets (
              key, kind, capabilities, active, provenance_json, onchain_slot, updated_at
            )
            values (${event.key}, ${event.allowlistKind}, ${event.capabilities}, ${event.active},
              ${JSON.stringify({ source: 'onchain_indexer', txSignature: event.txSignature })}::jsonb,
              ${event.slot}, now())
            on conflict (kind, key) do update set
              capabilities = excluded.capabilities, active = excluded.active,
              provenance_json = excluded.provenance_json, onchain_slot = excluded.onchain_slot,
              updated_at = now()
          `;
        }
        return;
      case 'protocol_initialized_v1':
      case 'protocol_pause_changed_v1':
        if (event.commitment === 'finalized' && event.configAccountVerified) {
          const outboxId = `${event.kind}:${event.txSignature}:${event.instructionIndex}:${event.eventIndex}`;
          await client`
            insert into outbox (id, topic, payload_json, attempts, available_at, created_at)
            values (${outboxId}, ${event.kind}, ${JSON.stringify(event)}::jsonb, 0, now(), now())
            on conflict (id) do nothing
          `;
        }
        return;
    }
  }

  public async applyFinalizedBatch(
    stream: string,
    events: readonly IndexedChainEvent[],
    cursor: ChainCursor,
    expectedCursor: ChainCursor,
  ): Promise<readonly ApplyIndexedEventResult[]> {
    if (
      cursor.stream !== stream ||
      expectedCursor.stream !== stream ||
      events.some((event) => event.commitment !== 'finalized')
    ) {
      throw new Error('A finalized batch may contain only finalized events for its stream');
    }
    return this.#sql.begin(async (transaction) => {
      await this.#lockProjectionTargetsSql(transaction, events);
      const cursorRows = await transaction<
        { readonly last_finalized_slot: string; readonly last_signature: string | null }[]
      >`
        select last_finalized_slot, last_signature from chain_cursors
        where stream = ${stream} for update
      `;
      const currentRow = cursorRows[0];
      if (
        (currentRow === undefined &&
          (expectedCursor.lastFinalizedSlot !== '0' || expectedCursor.lastSignature !== null)) ||
        (currentRow !== undefined &&
          (currentRow.last_finalized_slot !== expectedCursor.lastFinalizedSlot ||
            currentRow.last_signature !== expectedCursor.lastSignature))
      ) {
        throw new Error('Chain cursor changed while the finalized page was being applied');
      }
      if (
        currentRow !== undefined &&
        cursorIsBefore(cursor, {
          stream,
          lastFinalizedSlot: currentRow.last_finalized_slot,
          lastSignature: currentRow.last_signature,
        })
      ) {
        throw new Error('Chain cursor cannot move backwards');
      }
      const results: ApplyIndexedEventResult[] = [];
      for (const event of events) {
        results.push(await this.#applyIndexedEventSql(transaction, event));
      }
      await transaction`
        insert into chain_cursors (stream, last_finalized_slot, last_signature, updated_at)
        values (${stream}, ${cursor.lastFinalizedSlot}, ${cursor.lastSignature}, now())
        on conflict (stream) do update set
          last_finalized_slot = excluded.last_finalized_slot,
          last_signature = excluded.last_signature,
          updated_at = now()
      `;
      return results;
    });
  }
}

export function createPostgresRepository(
  databaseUrl: string,
  options?: PostgresDeskRepositoryOptions,
): PostgresDeskRepository {
  return new PostgresDeskRepository(databaseUrl, options);
}
