# ADR A10: Compact maker signature envelope and reviewed v0 transaction

- Status: Accepted for implementation; economic activation blocked
- Date: 2026-08-24
- Updated: 2026-08-27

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
ordered snapshot. A serializable reconciliation state machine requires each
submission to finalize, requires the completed table to become usable in a
later slot, and requires freeze to finalize before signing review. The
extension persists exact-byte workflow state and can prepare and simulate the
first step, but later lifecycle prompts remain unavailable while the trusted
wallet transport is disabled.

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
create-time-provisionable open-offer table. Native local-validator evidence then
uses a stricter taker-bound transaction with Test USDC, two compute-budget
instructions, and every destination ATA initially absent. The exact N=1..4
results and the older serialization model are separately identified in
`docs/offer-protocol.md`.

## Consequences

- The canonical bytes, offer hash, receipt PDAs, and replay domain do not change.
- Legacy signatures over raw canonical bytes are rejected by API, extension,
  client, and program expectations.
- Removing the redundant signature argument and compacting the Ed25519 message
  materially reduces wire size.
- With an isolated disposable taker and every destination ATA absent before
  each submission, the native taker-bound N=1 transaction is 1028 bytes across
  28 accounts. Its three simulations and finalized execution each consumed
  139,872 CU. N=2 is 1143 bytes across 33 accounts; its three simulations and
  finalized execution each consumed 188,640 CU.
- N=3 is 1258 bytes and N=4 is 1373 bytes. Both exceed Solana's 1232-byte
  packet limit, so the harness rejects them before simulation and before the
  program or its config is evaluated. This supports `max_give_nfts = 2` only
  as the current disposable native-local P0 candidate; it is not a production
  or devnet limit.
- Deterministic create/extend/freeze planning, serializable reconciliation,
  exact workflow persistence, bounded recovery, and frozen finalized RPC review
  are implemented and tested. The native harness finalized nine exact
  per-offer table lifecycles and verified lifecycle state again after validator
  restart.
- Frozen tables are deliberately required for signing. Mutable, unauthorized,
  missing, deactivated, wrong-content, wrong-address, and same-slot tables fail
  closed. Rotation/deactivation/close are not part of the frozen V1 policy.
- The previous modeled open-offer bound of three was superseded for MVP
  configuration by the native taker-bound packet boundary and validator run.
- Neither a persistent bridge nor a one-shot marketplace `MAIN`-world provider
  call is an authentication boundary: a hostile page can substitute a provider
  and proxy different bytes into the real wallet. Every production wallet call
  therefore fails closed under [ADR A12](A12-trusted-wallet-transport.md).
- Economic actions remain disabled until a separately authenticated
  Desk-controlled wallet transport, the remaining lifecycle UI steps, and a
  real browser-wallet/local-validator submit-to-finality E2E are complete.

The sanitized native-local candidate record is retained in
[`packages/localnet-p0/evidence/localnet-p0-summary.json`](../../packages/localnet-p0/evidence/localnet-p0-summary.json).
