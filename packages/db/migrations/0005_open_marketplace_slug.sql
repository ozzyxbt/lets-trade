ALTER TABLE "offers" DROP CONSTRAINT "offers_marketplace_valid";
ALTER TABLE "offers"
  ADD CONSTRAINT "offers_marketplace_valid"
  CHECK ("marketplace" IS NULL OR "marketplace" ~ '^[a-z0-9][a-z0-9_-]{0,63}$');
