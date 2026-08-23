import { and, desc, eq, inArray, lt, or, sql as drizzleSql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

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
  compareCommitment,
  type DeskRepository,
  IdempotencyConflictError,
  indexedEventEvidenceStrength,
} from './repository.js';

type SqlClient = ReturnType<typeof postgres>;
type OfferRow = typeof offers.$inferSelect;

type IndexedEventRow = {
  readonly commitment: IndexedChainEvent['commitment'];
  readonly payload_json: IndexedChainEvent;
};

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
      const idempotencyLock = `${idempotency.scope}\u0000${idempotency.key}`;
      await transaction.execute(
        drizzleSql`select pg_advisory_xact_lock(hashtextextended(${idempotencyLock}, 0))`,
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
        const response = existingKey.responseJson as { readonly offerHash?: unknown };
        if (typeof response.offerHash !== 'string') {
          throw new Error('Stored idempotency response is malformed');
        }
        return { offerHash: response.offerHash, replayed: true };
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
        .select({ offerHash: offers.offerHash })
        .from(offers)
        .where(eq(offers.offerHash, input.offerHash))
        .limit(1);
      const replayed = existingOffers.length > 0;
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
      }

      await transaction.insert(idempotencyKeys).values({
        scope: idempotency.scope,
        key: idempotency.key,
        requestHash: idempotency.requestHash,
        responseHash: input.offerHash,
        responseJson: { offerHash: input.offerHash },
        expiresAt: new Date(idempotency.expiresAt),
      });
      return { offerHash: input.offerHash, replayed };
    });

    const stored = await this.getOffer(result.offerHash);
    if (stored === null) throw new Error('Offer disappeared after a committed insert');
    return { offer: stored, replayed: result.replayed };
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
          row.marketplace === 'collector_crypt' || row.marketplace === 'phygitals'
            ? row.marketplace
            : null,
        pageUrl: row.pageUrl,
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
    return this.#sql.begin((transaction) => this.#applyIndexedEventSql(transaction, event));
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
        ${event.commitment}, ${event.kind}, ${client.json(event)}, ${event.programIdVerified},
        ${new Date(event.observedAt)}, now()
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

  async #applyProjectionSql(client: SqlClient, event: IndexedChainEvent): Promise<void> {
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
            where offer_hash = ${event.offerHash} and status <> 'settled'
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
              ${client.json({ source: 'onchain_indexer', txSignature: event.txSignature })},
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
            values (${outboxId}, ${event.kind}, ${client.json(event)}, 0, now(), now())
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
