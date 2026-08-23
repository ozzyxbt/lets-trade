# ADR A3: Restrict V1 settlement to explicitly simple NFT capabilities

Status: **Accepted provisionally**

Date: 2026-08-24

## Source caveat

The build brief's authoritative dependency, `/opt/data/forge/EXTENSION_MVP_SPEC.md`, is missing. This ADR records assumption A3 provisionally.

## Context

Solana assets that appear NFT-like can have materially different transfer rules. Programmable NFTs, compressed NFTs, and Token-2022 extensions may need token records, authorization rules, Merkle proofs, extra accounts, or transfer-hook behavior. Treating all detected assets as transferable would undermine atomicity and authorization checks.

## Decision

The initial allowlist supports non-programmable, non-compressed NFTs whose mint has `supply = 1` and `decimals = 0`, uses classic SPL Token or an explicitly enabled simple Token-2022 capability, and has Metaplex metadata that supports verified-collection or exact-mint allowlisting.

Classic non-programmable SPL Token NFTs are the core V1 settlement path. Token-2022 settlement remains disabled until the actual extension set is parsed, unsupported extensions are rejected, and the enabled capability has dedicated tests and security review.

pNFT, cNFT, transfer-hook, confidential, non-transferable, and unknown standards may be detected and displayed with an accurate label, but cannot be selected or settled.

## Consequences

- Detection capability and settlement capability are separate fields.
- On-chain code parses mint/metadata ownership and verified collection; it does not trust an API-supplied standard or collection string.
- Allowlist entries carry capability flags, and removal blocks new fills.
- Unsupported assets fail explicitly rather than passing through a generic token transfer.
- Adding a standard requires an ADR, account/CPI design, adversarial tests, transaction-size/compute measurements, and security review.

## Required verification

- Positive classic-NFT tests for both exact-mint and verified-collection allowlists.
- Negative pNFT, cNFT, unknown-program, and unsupported Token-2022 extension tests.
- Mint supply/decimals, metadata PDA, collection verification, token-program, and owner checks.

No collection address or capability rollout is claimed here.
