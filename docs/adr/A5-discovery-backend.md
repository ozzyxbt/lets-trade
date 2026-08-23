# ADR A5: Use a non-custodial discovery backend

Status: **Accepted provisionally**

Date: 2026-08-24

## Source caveat

The authoritative specification at `/opt/data/forge/EXTENSION_MVP_SPEC.md` is missing. This ADR records build-brief assumption A5 provisionally.

## Context

Offers are signed off-chain, so wallet-disconnected discovery, inbox/outbox views, notes, ranking metadata, and indexed lifecycle projections need durable searchable storage. These concerns do not justify trusting a server with settlement authority.

## Decision

V1 uses a Fastify API, PostgreSQL, and a Solana indexer/reconciler. The backend validates submissions, stores canonical signed offers and presentation metadata, serves read-only discovery, records attempts, and projects chain state.

The backend is not settlement authority. It holds no wallet private key, cannot mark an offer settled without chain evidence, and cannot weaken program checks. The settlement-authority PDA is controlled by program logic, not a backend secret.

## Consequences

- Wallet-disconnected reads and cursor-based exact-mint queries are supported.
- Write endpoints require domain-separated wallet proof, schema validation, idempotency, body limits, and maker/asset/IP rate limits.
- Chain events, receipts, nonce changes, allowlist changes, expiry, balances, and delegates are reconciled idempotently with slot/finality metadata.
- API availability affects discovery but not custody or the validity of already signed offers.
- PostgreSQL numeric values stay strings/`bigint` at TypeScript boundaries.
- Notes and advisory values are stored separately from signed economic bytes.

## Alternatives considered

- Chain-only offer discovery: rejected because the full offer is intentionally not stored on-chain and disconnected discovery/ranking still needs indexing.
- Trusted matching/custody service: prohibited.

## Required verification

- Signature/re-encode validation, idempotent create, pagination, rate limit, and exact-mint integration tests.
- Indexer restart, WebSocket gap, backfill, reorg/finality, and duplicate-event tests.
- Negative test proving a direct API status request cannot create `settled` state.

No deployed database, provider, or passing integration result is claimed here.
