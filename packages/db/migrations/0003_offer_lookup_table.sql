ALTER TABLE "offers" ADD COLUMN "lookup_table_address" text;
ALTER TABLE "offers" ADD COLUMN "lookup_table_addresses" jsonb;

ALTER TABLE "offers" ADD CONSTRAINT "offers_lookup_table_pair"
  CHECK (("lookup_table_address" IS NULL) = ("lookup_table_addresses" IS NULL));

ALTER TABLE "offers" ADD CONSTRAINT "offers_lookup_table_addresses_bounded"
  CHECK (
    "lookup_table_addresses" IS NULL OR (
      jsonb_typeof("lookup_table_addresses") = 'array'
      AND jsonb_array_length("lookup_table_addresses") BETWEEN 1 AND 256
    )
  );
