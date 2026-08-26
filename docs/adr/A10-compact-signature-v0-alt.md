# ADR A10: Compact maker signature envelope and reviewed v0 transaction

- Status: Accepted for implementation; economic activation blocked
- Date: 2026-08-24
- Updated: 2026-08-26

## Context

Putting the complete canonical offer in both the Ed25519 instruction and
`fill_offer`, and repeating the maker signature in `fill_offer`, made ordinary
atomic fills exceed Solana's 1232-byte packet limit. The build brief permits the
Ed25519 message to be either the canonical bytes or a defined hash envelope and
allows a versioned transaction with an Address Lookup Table when measurement
requires it.

An open offer also contains addresses that are unknowable at offer creation:
the accepting signer, that owner's current source token account for the target
NFT, and the accepting owner's destination ATAs. A feasibility result that puts
those addresses into a synthetic ALT is not operationally provisionable.

## Decision

V1 signs exactly:

```text
ASCII("DESK_OFFER_HASH") || u8(1) || SHA-256(canonical_offer)
```

The message is 48 bytes. `fill_offer` receives only the canonical offer bytes.
It recomputes the hash and envelope, requires the immediately preceding
self-contained one-signature Ed25519 instruction to contain the exact maker and
envelope, and relies on the Ed25519 precompile for signature verification.

The client contains a deterministic one-ALT v0 builder. It accepts only an
active table whose key and complete ordered address list equal a reviewed
snapshot, requires exactly one referenced table with valid unique indexes,
re-decodes the unsigned transaction with that table, compares every instruction
to reviewed intent, and rejects packets over 1232 bytes.

The lifecycle planner deterministically derives the table address from the
authority and recent slot, emits separate create, 20-address extend, and final
freeze steps, rejects duplicate/empty/over-capacity plans, and pins the exact
ordered snapshot. Submission is intentionally left to a higher-level workflow:
every extend must finalize, the completed table must become usable in a later
slot, and freeze must finalize before signing review.

The browser review gate derives table contents from V1 account roles rather
than accepting an arbitrary caller list. The acceptor signer, current target
source, and acceptor destinations are excluded; all remaining lookup-eligible
accounts retain deterministic first-use order. It loads the table with
`getAccountInfo` at finalized commitment, verifies the Address Lookup Table
program owner, non-executable flag, address, complete binary contents, active
state, frozen authority, and `context.slot > last_extended_slot`. It then
decompiles against that exact account and compares every resolved program,
account privilege, and data byte to reviewed intent.

Size tests distinguish an impossible all-address lower bound from a
create-time-provisionable open-offer table. The latter excludes the accepting
signer, current get-NFT source, and accepting-owner destinations. Its worst-case
fixture includes USDC, two compute-budget instructions, and every possible
idempotent destination-ATA creation. The measured 1-through-8 results are
recorded in `docs/offer-protocol.md` and pinned in tests.

## Consequences

- The canonical bytes, offer hash, receipt PDAs, and replay domain do not change.
- Legacy signatures over raw canonical bytes are rejected by API, extension,
  client, and program expectations.
- Removing the redundant signature argument and compacting the Ed25519 message
  materially reduces wire size.
- A create-time-provisionable table fits the modeled 1-, 2-, and 3-NFT packets;
  3 NFTs has only 6 bytes of packet headroom, and 4 NFTs does not fit.
- These byte measurements do not establish compute-unit headroom. They cannot
  be used alone to set `ProtocolConfig.max_give_nfts`.
- Deterministic create/extend/freeze planning and frozen finalized RPC review
  are implemented and unit tested. Transaction submission, confirmation waits,
  lifecycle persistence/recovery, and operational retry/idempotency are not.
- Frozen tables are deliberately required for signing. Mutable, unauthorized,
  missing, deactivated, wrong-content, wrong-address, and same-slot tables fail
  closed. Rotation/deactivation/close are not part of the frozen V1 policy.
- The measured packet-safe modeled bound is 3 give NFTs. This is not a
  compute-safe maximum and must not set `ProtocolConfig.max_give_nfts` without
  validator compute measurements.
- The persistent page `postMessage` wallet bridge was removed because a host
  page can observe any channel carried on that same boundary. Reviewed wallet
  invocation now fails closed until a direct one-shot MAIN-world mechanism and
  real wallet E2E exist.
- Economic actions remain disabled until lifecycle submission/recovery,
  validator compute benchmarks, simulation, local-validator integration, the
  one-shot wallet invocation, and wallet E2E are complete.
