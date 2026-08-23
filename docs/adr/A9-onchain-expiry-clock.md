# ADR A9: Enforce expiry with the on-chain clock

Status: **Accepted provisionally**

Date: 2026-08-24

## Source caveat

`/opt/data/forge/EXTENSION_MVP_SPEC.md` is missing. This ADR records build-brief assumption A9 and remains provisional.

## Context

Browser and API clocks can drift or be manipulated. Settlement validity needs one execution-time authority and an unambiguous boundary.

## Decision

`fill_offer` uses Solana `Clock.unix_timestamp`. An offer is valid only when `Clock.unix_timestamp < expiry_unix`; equality is expired. The UI and API clocks are display/projection aids only.

The API may enforce a maximum TTL when accepting a new offer, but that policy does not replace the program's expiry check. The signed value is an `i64` little-endian Unix timestamp in canonical bytes.

## Consequences

- Client countdowns can disagree briefly with chain time; the UI must refresh and explain an execution-time expiry failure.
- An expiry sweeper projects `expired` in PostgreSQL, while the program remains authoritative.
- A failed attempt at the boundary does not create a terminal `failed` offer state; reconciliation derives `expired`.
- Timezone and locale formatting never alter the signed timestamp.

## Required verification

- Program tests for one second before expiry, equality, and after expiry.
- Unit tests for integer range, timezone-independent formatting, and server maximum-TTL policy.
- E2E refresh after an expiry-race simulation failure.

No chain time observation or passing result is recorded here.
