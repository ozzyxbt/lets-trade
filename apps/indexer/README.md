# Finalized Solana indexer

`@desk/indexer` is the correctness path for settlement-program projections. It
polls `getSignaturesForAddress` at `finalized`, follows the RPC's opaque
transaction order across same-slot signatures, decodes the configured Anchor
program's logs, verifies relevant PDAs through finalized account reads, and
commits events plus the exact transaction cursor in one database transaction.

Run migrations first, then configure:

- `DATABASE_URL`
- `SOLANA_RPC_HTTP`
- `SOLANA_PROGRAM_ID`
- `SOLANA_GENESIS_HASH`
- `SOLANA_FINALITY=finalized`
- `INDEXER_START_SLOT` (normally the program deployment slot)

Optional polling, page, timeout, retry, and backoff bounds are documented in
the repository `.env.example`. Start the compiled executable with
`pnpm --filter @desk/indexer build && pnpm --filter @desk/indexer start`, or use
`pnpm dev:indexer` during development.

The worker intentionally stops instead of advancing its cursor when it cannot
find the exact prior signature, exhausts its configured backfill window,
encounters malformed program logs, or cannot verify required account evidence.
On first bootstrap, a short address-history page is accepted only when the RPC's
ledger and first-available-block floors prove that `INDEXER_START_SLOT` is still
retained. Set that value to the inclusive deployment/backfill slot; `0` is only
appropriate for a fresh local validator. Signatures are opaque cursor tokens and
are never sorted lexically.

WebSocket/confirmed subscriptions are not wired yet. They remain an optional
low-latency path; finalized polling and exact-cursor backfill are the implemented
correctness path. Provider failover, open-offer token-account polling, an HTTP
metrics endpoint, and local-validator disconnect/restart integration evidence
also remain release gates.
