ALTER TABLE "offer_attempts" ADD COLUMN "observer" text;
ALTER TABLE "offer_attempts" ADD COLUMN "client_signature" text;
ALTER TABLE "offer_attempts" ADD COLUMN "intent_nonce" text;
ALTER TABLE "offer_attempts" ADD COLUMN "issued_at_unix" numeric(20,0);
ALTER TABLE "offer_attempts" ADD COLUMN "expires_at_unix" numeric(20,0);

ALTER TABLE "asset_preferences" ADD COLUMN "intent_nonce" text;
ALTER TABLE "asset_preferences" ADD COLUMN "issued_at_unix" numeric(20,0);
ALTER TABLE "asset_preferences" ADD COLUMN "expires_at_unix" numeric(20,0);

CREATE TABLE "cancel_observations" (
  "id" text PRIMARY KEY NOT NULL,
  "offer_hash" text NOT NULL,
  "maker" text NOT NULL,
  "tx_signature" text NOT NULL,
  "client_signature" text NOT NULL,
  "intent_nonce" text NOT NULL,
  "issued_at_unix" numeric(20,0) NOT NULL,
  "expires_at_unix" numeric(20,0) NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "cancel_observations_offer_hash_offers_offer_hash_fk"
    FOREIGN KEY ("offer_hash") REFERENCES "public"."offers"("offer_hash") ON DELETE cascade,
  CONSTRAINT "cancel_observations_time_order" CHECK ("expires_at_unix" > "issued_at_unix")
);
CREATE UNIQUE INDEX "cancel_observations_offer_tx_uidx"
  ON "cancel_observations" ("offer_hash", "tx_signature");
CREATE INDEX "cancel_observations_offer_created_idx"
  ON "cancel_observations" ("offer_hash", "created_at");

CREATE TABLE "signed_intent_replays" (
  "action" text NOT NULL,
  "signer" text NOT NULL,
  "nonce" text NOT NULL,
  "request_hash" text NOT NULL,
  "response_json" jsonb NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "signed_intent_replays_pk" PRIMARY KEY("action", "signer", "nonce"),
  CONSTRAINT "signed_intent_replays_action_valid"
    CHECK ("action" IN ('cancel_observation','offer_attempt','asset_preference'))
);
CREATE INDEX "signed_intent_replays_expiry_idx" ON "signed_intent_replays" ("expires_at");
