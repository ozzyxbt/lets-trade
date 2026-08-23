CREATE TABLE "offers" (
  "offer_hash" text PRIMARY KEY NOT NULL,
  "version" smallint NOT NULL,
  "chain" text NOT NULL,
  "cluster" text NOT NULL,
  "cluster_genesis_hash" text NOT NULL,
  "program_id" text NOT NULL,
  "maker" text NOT NULL,
  "taker" text,
  "get_mint" text NOT NULL,
  "get_token_program" text NOT NULL,
  "canonical_bytes" bytea NOT NULL,
  "maker_signature" bytea NOT NULL,
  "expiry_unix" numeric(20,0) NOT NULL,
  "nonce" numeric(20,0) NOT NULL,
  "salt" bytea NOT NULL,
  "status" text NOT NULL,
  "status_reason" text,
  "status_slot" numeric(20,0),
  "status_commitment" text,
  "settlement_tx_signature" text,
  "note" text,
  "marketplace" text,
  "page_url" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "offers_chain_solana" CHECK ("chain" = 'solana'),
  CONSTRAINT "offers_version_v1" CHECK ("version" = 1),
  CONSTRAINT "offers_hash_hex" CHECK ("offer_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "offers_canonical_bytes_bounded" CHECK (octet_length("canonical_bytes") BETWEEN 200 AND 8192),
  CONSTRAINT "offers_signature_ed25519" CHECK (octet_length("maker_signature") = 64),
  CONSTRAINT "offers_salt_32_bytes" CHECK (octet_length("salt") = 32),
  CONSTRAINT "offers_nonce_u64" CHECK ("nonce" >= 0 AND "nonce" <= 18446744073709551615),
  CONSTRAINT "offers_expiry_i64" CHECK ("expiry_unix" BETWEEN -9223372036854775808 AND 9223372036854775807),
  CONSTRAINT "offers_status_valid" CHECK ("status" IN ('draft','open','fill_pending','accepted','stale','expired','cancelled','settled')),
  CONSTRAINT "offers_commitment_valid" CHECK ("status_commitment" IS NULL OR "status_commitment" IN ('processed','confirmed','finalized')),
  CONSTRAINT "offers_status_slot_u64" CHECK ("status_slot" IS NULL OR ("status_slot" >= 0 AND "status_slot" <= 18446744073709551615)),
  CONSTRAINT "offers_settled_evidence" CHECK ("status" <> 'settled' OR ("settlement_tx_signature" IS NOT NULL AND "status_commitment" = 'finalized' AND "status_slot" IS NOT NULL)),
  CONSTRAINT "offers_note_length" CHECK ("note" IS NULL OR char_length("note") <= 140),
  CONSTRAINT "offers_marketplace_valid" CHECK ("marketplace" IS NULL OR "marketplace" IN ('collector_crypt','phygitals'))
);

CREATE INDEX "offers_exact_mint_status_created_idx"
  ON "offers" ("chain", "get_mint", "status", "created_at", "offer_hash");
CREATE INDEX "offers_maker_status_idx" ON "offers" ("maker", "status");

CREATE TABLE "offer_give_nfts" (
  "offer_hash" text NOT NULL,
  "position" integer NOT NULL,
  "mint" text NOT NULL,
  "token_program" text NOT NULL,
  "source_token_account" text NOT NULL,
  CONSTRAINT "offer_give_nfts_pk" PRIMARY KEY ("offer_hash", "position"),
  CONSTRAINT "offer_give_nfts_offer_hash_offers_offer_hash_fk"
    FOREIGN KEY ("offer_hash") REFERENCES "offers"("offer_hash") ON DELETE CASCADE,
  CONSTRAINT "offer_give_nfts_position_nonnegative" CHECK ("position" >= 0)
);
CREATE UNIQUE INDEX "offer_give_nfts_offer_mint_uidx"
  ON "offer_give_nfts" ("offer_hash", "mint");
CREATE UNIQUE INDEX "offer_give_nfts_offer_source_uidx"
  ON "offer_give_nfts" ("offer_hash", "source_token_account");

CREATE TABLE "offer_usdc" (
  "offer_hash" text PRIMARY KEY NOT NULL,
  "mint" text NOT NULL,
  "amount_base_units" numeric(20,0) NOT NULL,
  "decimals" smallint NOT NULL,
  "source_token_account" text NOT NULL,
  CONSTRAINT "offer_usdc_offer_hash_offers_offer_hash_fk"
    FOREIGN KEY ("offer_hash") REFERENCES "offers"("offer_hash") ON DELETE CASCADE,
  CONSTRAINT "offer_usdc_amount_u64_positive" CHECK (
    "amount_base_units" > 0 AND "amount_base_units" <= 18446744073709551615
  ),
  CONSTRAINT "offer_usdc_decimals_valid" CHECK ("decimals" BETWEEN 0 AND 255)
);

CREATE TABLE "offer_attempts" (
  "id" text PRIMARY KEY NOT NULL,
  "offer_hash" text NOT NULL,
  "tx_signature" text NOT NULL,
  "state" text NOT NULL,
  "slot" numeric(20,0),
  "commitment" text,
  "error_code" text,
  "raw_error_json" jsonb,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "offer_attempts_offer_hash_offers_offer_hash_fk"
    FOREIGN KEY ("offer_hash") REFERENCES "offers"("offer_hash") ON DELETE CASCADE,
  CONSTRAINT "offer_attempts_commitment_valid" CHECK ("commitment" IS NULL OR "commitment" IN ('processed','confirmed','finalized')),
  CONSTRAINT "offer_attempts_slot_u64" CHECK ("slot" IS NULL OR ("slot" >= 0 AND "slot" <= 18446744073709551615))
);
CREATE UNIQUE INDEX "offer_attempts_signature_uidx" ON "offer_attempts" ("tx_signature");

CREATE TABLE "assets" (
  "mint" text PRIMARY KEY NOT NULL,
  "collection_mint" text,
  "collection_verified" boolean DEFAULT false NOT NULL,
  "standard" text NOT NULL,
  "token_program" text NOT NULL,
  "metadata_json" jsonb,
  "owner" text,
  "owner_slot" numeric(20,0),
  "capability" text NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "assets_owner_slot_u64" CHECK ("owner_slot" IS NULL OR ("owner_slot" >= 0 AND "owner_slot" <= 18446744073709551615))
);

CREATE TABLE "asset_preferences" (
  "owner" text NOT NULL,
  "mint" text NOT NULL,
  "accepting_offers" boolean NOT NULL,
  "signature" text NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "asset_preferences_pk" PRIMARY KEY ("owner", "mint")
);

CREATE TABLE "allowlist_assets" (
  "key" text NOT NULL,
  "kind" text NOT NULL,
  "capabilities" integer NOT NULL,
  "active" boolean NOT NULL,
  "provenance_json" jsonb NOT NULL,
  "onchain_slot" numeric(20,0),
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "allowlist_assets_pk" PRIMARY KEY ("kind", "key"),
  CONSTRAINT "allowlist_assets_kind_valid" CHECK ("kind" IN ('verified_collection','mint')),
  CONSTRAINT "allowlist_assets_capabilities_u16" CHECK ("capabilities" BETWEEN 0 AND 65535),
  CONSTRAINT "allowlist_assets_onchain_slot_u64" CHECK ("onchain_slot" IS NULL OR ("onchain_slot" >= 0 AND "onchain_slot" <= 18446744073709551615))
);

CREATE TABLE "maker_states" (
  "maker" text PRIMARY KEY NOT NULL,
  "min_nonce" numeric(20,0) NOT NULL,
  "onchain_slot" numeric(20,0) NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "maker_states_nonce_u64" CHECK ("min_nonce" >= 0 AND "min_nonce" <= 18446744073709551615),
  CONSTRAINT "maker_states_slot_u64" CHECK ("onchain_slot" >= 0 AND "onchain_slot" <= 18446744073709551615)
);

CREATE TABLE "chain_cursors" (
  "stream" text PRIMARY KEY NOT NULL,
  "last_finalized_slot" numeric(20,0) NOT NULL,
  "last_signature" text,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chain_cursors_slot_u64" CHECK ("last_finalized_slot" >= 0 AND "last_finalized_slot" <= 18446744073709551615)
);

CREATE TABLE "indexed_chain_events" (
  "tx_signature" text NOT NULL,
  "instruction_index" integer NOT NULL,
  "event_index" integer NOT NULL,
  "slot" numeric(20,0) NOT NULL,
  "commitment" text NOT NULL,
  "kind" text NOT NULL,
  "payload_json" jsonb NOT NULL,
  "program_id_verified" boolean NOT NULL,
  "observed_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "indexed_chain_events_pk" PRIMARY KEY ("tx_signature", "instruction_index", "event_index"),
  CONSTRAINT "indexed_chain_events_positions_nonnegative" CHECK ("instruction_index" >= 0 AND "event_index" >= 0 AND "slot" >= 0 AND "slot" <= 18446744073709551615),
  CONSTRAINT "indexed_chain_events_commitment_valid" CHECK ("commitment" IN ('processed','confirmed','finalized')),
  CONSTRAINT "indexed_chain_events_kind_valid" CHECK ("kind" IN ('offer_settled_v1','offer_cancelled_v1','maker_state_initialized_v1','maker_min_nonce_advanced_v1','allowlist_updated_v1','protocol_initialized_v1','protocol_pause_changed_v1'))
);
CREATE INDEX "indexed_chain_events_slot_idx" ON "indexed_chain_events" ("slot");

CREATE TABLE "outbox" (
  "id" text PRIMARY KEY NOT NULL,
  "topic" text NOT NULL,
  "payload_json" jsonb NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "available_at" timestamp with time zone DEFAULT now() NOT NULL,
  "processed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "outbox_attempts_nonnegative" CHECK ("attempts" >= 0)
);
CREATE INDEX "outbox_available_idx" ON "outbox" ("processed_at", "available_at");

CREATE TABLE "idempotency_keys" (
  "scope" text NOT NULL,
  "key" text NOT NULL,
  "request_hash" text NOT NULL,
  "response_hash" text NOT NULL,
  "response_json" jsonb NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "idempotency_keys_pk" PRIMARY KEY ("scope", "key")
);
CREATE INDEX "idempotency_keys_expiry_idx" ON "idempotency_keys" ("expires_at");
