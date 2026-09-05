import {
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

const createdAt = () =>
  timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow();
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow();

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType() {
    return 'bytea';
  },
  toDriver(value) {
    return value;
  },
  fromDriver(value) {
    return new Uint8Array(value);
  },
});

export const offers = pgTable(
  'offers',
  {
    offerHash: text('offer_hash').primaryKey(),
    version: smallint('version').notNull(),
    chain: text('chain').notNull(),
    cluster: text('cluster').notNull(),
    clusterGenesisHash: text('cluster_genesis_hash').notNull(),
    programId: text('program_id').notNull(),
    maker: text('maker').notNull(),
    taker: text('taker'),
    getMint: text('get_mint').notNull(),
    getTokenProgram: text('get_token_program').notNull(),
    canonicalBytes: bytea('canonical_bytes').notNull(),
    makerSignature: bytea('maker_signature').notNull(),
    expiryUnix: numeric('expiry_unix', { precision: 20, scale: 0 }).notNull(),
    nonce: numeric('nonce', { precision: 20, scale: 0 }).notNull(),
    salt: bytea('salt').notNull(),
    status: text('status').notNull(),
    statusReason: text('status_reason'),
    statusSlot: numeric('status_slot', { precision: 20, scale: 0 }),
    statusCommitment: text('status_commitment'),
    settlementTxSignature: text('settlement_tx_signature'),
    note: text('note'),
    marketplace: text('marketplace'),
    pageUrl: text('page_url'),
    lookupTableAddress: text('lookup_table_address'),
    lookupTableAddresses: jsonb('lookup_table_addresses').$type<readonly string[]>(),
    creationFingerprint: text('creation_fingerprint'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index('offers_exact_mint_status_created_idx').on(
      table.chain,
      table.getMint,
      table.status,
      table.createdAt,
      table.offerHash,
    ),
    index('offers_maker_status_idx').on(table.maker, table.status),
    check('offers_chain_solana', sql`${table.chain} = 'solana'`),
    check('offers_version_v1', sql`${table.version} = 1`),
    check('offers_hash_hex', sql`${table.offerHash} ~ '^[0-9a-f]{64}$'`),
    check(
      'offers_creation_fingerprint_hex',
      sql`${table.creationFingerprint} is null or ${table.creationFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'offers_lookup_table_pair',
      sql`(${table.lookupTableAddress} is null) = (${table.lookupTableAddresses} is null)`,
    ),
    check(
      'offers_lookup_table_addresses_bounded',
      sql`${table.lookupTableAddresses} is null or (jsonb_typeof(${table.lookupTableAddresses}) = 'array' and jsonb_array_length(${table.lookupTableAddresses}) between 1 and 256)`,
    ),
    check(
      'offers_canonical_bytes_bounded',
      sql`octet_length(${table.canonicalBytes}) between 200 and 8192`,
    ),
    check('offers_signature_ed25519', sql`octet_length(${table.makerSignature}) = 64`),
    check('offers_salt_32_bytes', sql`octet_length(${table.salt}) = 32`),
    check('offers_nonce_u64', sql`${table.nonce} >= 0 and ${table.nonce} <= 18446744073709551615`),
    check(
      'offers_expiry_i64',
      sql`${table.expiryUnix} between -9223372036854775808 and 9223372036854775807`,
    ),
    check(
      'offers_status_valid',
      sql`${table.status} in ('draft','open','fill_pending','accepted','stale','expired','cancelled','settled')`,
    ),
    check('offers_note_length', sql`${table.note} is null or char_length(${table.note}) <= 140`),
    check(
      'offers_commitment_valid',
      sql`${table.statusCommitment} is null or ${table.statusCommitment} in ('processed','confirmed','finalized')`,
    ),
    check(
      'offers_status_slot_u64',
      sql`${table.statusSlot} is null or (${table.statusSlot} >= 0 and ${table.statusSlot} <= 18446744073709551615)`,
    ),
    check(
      'offers_settled_evidence',
      sql`${table.status} <> 'settled' or (${table.settlementTxSignature} is not null and ${table.statusCommitment} = 'finalized' and ${table.statusSlot} is not null)`,
    ),
    check(
      'offers_marketplace_valid',
      sql`${table.marketplace} is null or ${table.marketplace} in ('collector_crypt','phygitals')`,
    ),
  ],
);

export const offerGiveNfts = pgTable(
  'offer_give_nfts',
  {
    offerHash: text('offer_hash')
      .notNull()
      .references(() => offers.offerHash, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    mint: text('mint').notNull(),
    tokenProgram: text('token_program').notNull(),
    sourceTokenAccount: text('source_token_account').notNull(),
  },
  (table) => [
    primaryKey({ name: 'offer_give_nfts_pk', columns: [table.offerHash, table.position] }),
    uniqueIndex('offer_give_nfts_offer_mint_uidx').on(table.offerHash, table.mint),
    uniqueIndex('offer_give_nfts_offer_source_uidx').on(table.offerHash, table.sourceTokenAccount),
    check('offer_give_nfts_position_nonnegative', sql`${table.position} >= 0`),
  ],
);

export const offerUsdc = pgTable(
  'offer_usdc',
  {
    offerHash: text('offer_hash')
      .primaryKey()
      .references(() => offers.offerHash, { onDelete: 'cascade' }),
    mint: text('mint').notNull(),
    amountBaseUnits: numeric('amount_base_units', { precision: 20, scale: 0 }).notNull(),
    decimals: smallint('decimals').notNull(),
    sourceTokenAccount: text('source_token_account').notNull(),
  },
  (table) => [
    check(
      'offer_usdc_amount_u64_positive',
      sql`${table.amountBaseUnits} > 0 and ${table.amountBaseUnits} <= 18446744073709551615`,
    ),
    check('offer_usdc_decimals_valid', sql`${table.decimals} between 0 and 255`),
  ],
);

export const offerAttempts = pgTable(
  'offer_attempts',
  {
    id: text('id').primaryKey(),
    offerHash: text('offer_hash')
      .notNull()
      .references(() => offers.offerHash, { onDelete: 'cascade' }),
    txSignature: text('tx_signature').notNull(),
    state: text('state').notNull(),
    slot: numeric('slot', { precision: 20, scale: 0 }),
    commitment: text('commitment'),
    errorCode: text('error_code'),
    rawErrorJson: jsonb('raw_error_json'),
    observer: text('observer'),
    clientSignature: text('client_signature'),
    intentNonce: text('intent_nonce'),
    issuedAtUnix: numeric('issued_at_unix', { precision: 20, scale: 0 }),
    expiresAtUnix: numeric('expires_at_unix', { precision: 20, scale: 0 }),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('offer_attempts_signature_uidx').on(table.txSignature),
    check(
      'offer_attempts_commitment_valid',
      sql`${table.commitment} is null or ${table.commitment} in ('processed','confirmed','finalized')`,
    ),
    check(
      'offer_attempts_slot_u64',
      sql`${table.slot} is null or (${table.slot} >= 0 and ${table.slot} <= 18446744073709551615)`,
    ),
  ],
);

export const assets = pgTable(
  'assets',
  {
    mint: text('mint').primaryKey(),
    collectionMint: text('collection_mint'),
    collectionVerified: boolean('collection_verified').notNull().default(false),
    standard: text('standard').notNull(),
    tokenProgram: text('token_program').notNull(),
    metadataJson: jsonb('metadata_json'),
    owner: text('owner'),
    ownerSlot: numeric('owner_slot', { precision: 20, scale: 0 }),
    capability: text('capability').notNull(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      'assets_owner_slot_u64',
      sql`${table.ownerSlot} is null or (${table.ownerSlot} >= 0 and ${table.ownerSlot} <= 18446744073709551615)`,
    ),
  ],
);

export const assetPreferences = pgTable(
  'asset_preferences',
  {
    owner: text('owner').notNull(),
    mint: text('mint').notNull(),
    acceptingOffers: boolean('accepting_offers').notNull(),
    signature: text('signature').notNull(),
    intentNonce: text('intent_nonce'),
    issuedAtUnix: numeric('issued_at_unix', { precision: 20, scale: 0 }),
    expiresAtUnix: numeric('expires_at_unix', { precision: 20, scale: 0 }),
    updatedAt: updatedAt(),
  },
  (table) => [primaryKey({ name: 'asset_preferences_pk', columns: [table.owner, table.mint] })],
);

export const cancelObservations = pgTable(
  'cancel_observations',
  {
    id: text('id').primaryKey(),
    offerHash: text('offer_hash')
      .notNull()
      .references(() => offers.offerHash, { onDelete: 'cascade' }),
    maker: text('maker').notNull(),
    txSignature: text('tx_signature').notNull(),
    clientSignature: text('client_signature').notNull(),
    intentNonce: text('intent_nonce').notNull(),
    issuedAtUnix: numeric('issued_at_unix', { precision: 20, scale: 0 }).notNull(),
    expiresAtUnix: numeric('expires_at_unix', { precision: 20, scale: 0 }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('cancel_observations_offer_tx_uidx').on(table.offerHash, table.txSignature),
    index('cancel_observations_offer_created_idx').on(table.offerHash, table.createdAt),
    check('cancel_observations_time_order', sql`${table.expiresAtUnix} > ${table.issuedAtUnix}`),
  ],
);

export const allowlistAssets = pgTable(
  'allowlist_assets',
  {
    key: text('key').notNull(),
    kind: text('kind').notNull(),
    capabilities: integer('capabilities').notNull(),
    active: boolean('active').notNull(),
    provenanceJson: jsonb('provenance_json').notNull(),
    onchainSlot: numeric('onchain_slot', { precision: 20, scale: 0 }),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ name: 'allowlist_assets_pk', columns: [table.kind, table.key] }),
    check('allowlist_assets_kind_valid', sql`${table.kind} in ('verified_collection','mint')`),
    check('allowlist_assets_capabilities_u16', sql`${table.capabilities} between 0 and 65535`),
    check(
      'allowlist_assets_onchain_slot_u64',
      sql`${table.onchainSlot} is null or (${table.onchainSlot} >= 0 and ${table.onchainSlot} <= 18446744073709551615)`,
    ),
  ],
);

export const makerStates = pgTable(
  'maker_states',
  {
    maker: text('maker').primaryKey(),
    minNonce: numeric('min_nonce', { precision: 20, scale: 0 }).notNull(),
    onchainSlot: numeric('onchain_slot', { precision: 20, scale: 0 }).notNull(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      'maker_states_nonce_u64',
      sql`${table.minNonce} >= 0 and ${table.minNonce} <= 18446744073709551615`,
    ),
    check(
      'maker_states_slot_u64',
      sql`${table.onchainSlot} >= 0 and ${table.onchainSlot} <= 18446744073709551615`,
    ),
  ],
);

export const chainCursors = pgTable(
  'chain_cursors',
  {
    stream: text('stream').primaryKey(),
    lastFinalizedSlot: numeric('last_finalized_slot', { precision: 20, scale: 0 }).notNull(),
    lastSignature: text('last_signature'),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      'chain_cursors_slot_u64',
      sql`${table.lastFinalizedSlot} >= 0 and ${table.lastFinalizedSlot} <= 18446744073709551615`,
    ),
  ],
);

export const indexedChainEvents = pgTable(
  'indexed_chain_events',
  {
    txSignature: text('tx_signature').notNull(),
    instructionIndex: integer('instruction_index').notNull(),
    eventIndex: integer('event_index').notNull(),
    slot: numeric('slot', { precision: 20, scale: 0 }).notNull(),
    commitment: text('commitment').notNull(),
    kind: text('kind').notNull(),
    payloadJson: jsonb('payload_json').notNull(),
    programIdVerified: boolean('program_id_verified').notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true, mode: 'date' }).notNull(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({
      name: 'indexed_chain_events_pk',
      columns: [table.txSignature, table.instructionIndex, table.eventIndex],
    }),
    index('indexed_chain_events_slot_idx').on(table.slot),
    index('indexed_chain_events_offer_hash_idx').on(sql`(${table.payloadJson} ->> 'offerHash')`),
    check(
      'indexed_chain_events_positions_nonnegative',
      sql`${table.instructionIndex} >= 0 and ${table.eventIndex} >= 0 and ${table.slot} >= 0 and ${table.slot} <= 18446744073709551615`,
    ),
    check(
      'indexed_chain_events_commitment_valid',
      sql`${table.commitment} in ('processed','confirmed','finalized')`,
    ),
    check(
      'indexed_chain_events_kind_valid',
      sql`${table.kind} in ('offer_settled_v1','offer_cancelled_v1','maker_state_initialized_v1','maker_min_nonce_advanced_v1','allowlist_updated_v1','protocol_initialized_v1','protocol_pause_changed_v1')`,
    ),
  ],
);

export const outbox = pgTable(
  'outbox',
  {
    id: text('id').primaryKey(),
    topic: text('topic').notNull(),
    payloadJson: jsonb('payload_json').notNull(),
    attempts: integer('attempts').notNull().default(0),
    availableAt: timestamp('available_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (table) => [
    index('outbox_available_idx').on(table.processedAt, table.availableAt),
    check('outbox_attempts_nonnegative', sql`${table.attempts} >= 0`),
  ],
);

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    responseHash: text('response_hash').notNull(),
    responseJson: jsonb('response_json').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ name: 'idempotency_keys_pk', columns: [table.scope, table.key] }),
    index('idempotency_keys_expiry_idx').on(table.expiresAt),
  ],
);

export const signedIntentReplays = pgTable(
  'signed_intent_replays',
  {
    action: text('action').notNull(),
    signer: text('signer').notNull(),
    nonce: text('nonce').notNull(),
    requestHash: text('request_hash').notNull(),
    responseJson: jsonb('response_json').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({
      name: 'signed_intent_replays_pk',
      columns: [table.action, table.signer, table.nonce],
    }),
    index('signed_intent_replays_expiry_idx').on(table.expiresAt),
    check(
      'signed_intent_replays_action_valid',
      sql`${table.action} in ('cancel_observation','offer_attempt','asset_preference')`,
    ),
  ],
);
