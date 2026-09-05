CREATE INDEX "indexed_chain_events_offer_hash_idx"
  ON "indexed_chain_events" (("payload_json" ->> 'offerHash'));
