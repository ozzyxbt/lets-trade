# ADR A1: USDC is maker-side only in V1

Status: **Accepted provisionally**

Date: 2026-08-24

## Source caveat

`/opt/data/forge/EXTENSION_MVP_SPEC.md`, named as authoritative by the build brief, is missing. This decision records assumption A1 from the available brief and must be reconciled when the source specification is supplied.

## Context

An NFT-for-NFT offer may include a fungible-token top-up. Supporting cash flow in both directions would increase canonical encoding, review, approval, and settlement ambiguity.

## Decision

In schema version 1, optional USDC is a `give` leg from the maker to the accepting target-NFT owner. The target owner cannot owe USDC to the maker. The leg is absent or contains the configured cluster USDC mint and a positive `u64` amount in base units.

Reverse top-ups require a new schema version and a separate protocol/security review. They cannot be introduced as a UI-only interpretation of V1 bytes.

## Consequences

- The maker approves the settlement-authority PDA for the exact USDC amount during offer creation.
- The accept transaction transfers USDC maker-to-taker in the same atomic transaction as every NFT leg.
- UI labels, balance deltas, canonical decoding, and wallet review all show the same direction.
- API and program validation reject zero, negative, overflowed, unconfigured-mint, or taker-funded USDC representations.
- The limitation reduces V1 expressiveness but makes signing intent and allowance semantics unambiguous.

## Required verification

- Golden vectors with and without USDC, including maximum `u64`.
- Amount parsing tests for excessive decimals, locale punctuation, zero, and overflow.
- Program tests for exact maker/taker balance deltas and insufficient/revoked delegation.
- UI/E2E review showing direction, exact base-unit-derived display amount, and fee `0`.

No token address or passing result is recorded here.
