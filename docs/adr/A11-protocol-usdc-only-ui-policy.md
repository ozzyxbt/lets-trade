# A11: Retain protocol USDC-only capability; require an NFT in the MVP composer

- Status: Accepted provisionally
- Date: 2026-08-26

## Context

The available build brief conflicts with itself. Its product summary describes
the maker giving `1..N` NFTs plus optional USDC, while its detailed invariant
and required golden vectors allow zero give NFTs when a positive USDC leg is
present. The missing authoritative `EXTENSION_MVP_SPEC.md` cannot currently
resolve that conflict.

Collector Crypt and Phygitals already expose marketplace-native cash offers.
Desk does not need to duplicate that composer experience in its MVP, but
removing the canonical form would narrow an already implemented and tested wire
contract without a security or settlement necessity.

## Decision

Canonical V1 and the settlement program retain the USDC-only form:

- `give_nft_count` may be zero;
- when it is zero, a positive configured-USDC leg must be present;
- an all-empty maker side remains invalid.

The Desk MVP offer composer applies a narrower product policy:

- a user must select at least one supported, allowlisted maker NFT;
- the user may add maker-funded USDC;
- no cash-only creation control is exposed in the extension.

The API and protocol decoders continue accepting correctly signed,
protocol-valid USDC-only records. This preserves wire compatibility and the
committed cross-language golden vector. The product-layer restriction is not a
new canonical schema rule.

Marketplace-native Collector Crypt or Phygitals offers may later appear in a
separate external-offers view only when independently verified. Each such item
must be clearly labeled external and read-only, include its source and
observation time, and link to the originating marketplace. It is not a Desk
offer and cannot use Desk settlement without a dedicated integration and review.

## Consequences

- No TypeScript/Rust codec, program, API, or golden-vector migration is needed.
- Future composer tests must prove that zero-NFT creation is unavailable while
  NFT-only and NFT-plus-USDC composition remain available.
- Protocol tests continue covering USDC-only settlement and the invalid
  all-empty boundary.
- External-offer display does not establish marketplace affiliation, execution
  authority, current fillability, or Desk settlement support.
- This decision must be reconciled if the missing authoritative specification
  becomes available.
