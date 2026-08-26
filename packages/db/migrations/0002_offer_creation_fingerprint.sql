ALTER TABLE "offers" ADD COLUMN "creation_fingerprint" text;

ALTER TABLE "offers" ADD CONSTRAINT "offers_creation_fingerprint_hex"
  CHECK (
    "creation_fingerprint" IS NULL
    OR "creation_fingerprint" ~ '^[0-9a-f]{64}$'
  );
