# ADR A8: Open offers remain bound to the target owner

Status: **Accepted provisionally**

Date: 2026-08-24

## Source caveat

The authoritative source `/opt/data/forge/EXTENSION_MVP_SPEC.md` is missing. This ADR records assumption A8 from the build brief provisionally.

## Context

An offer with no explicit `taker` is open for discovery, but “open” must not mean any caller can redirect settlement. Acceptance is a property of current ownership of the requested target NFT.

## Decision

When `taker` is absent, only the signer who owns the exact `get` NFT source account at execution time may accept. When `taker` is present, the signer must both equal that public key and own the target NFT at execution time.

The target NFT transfers from that owner to the maker. All give assets and optional maker-side USDC transfer only to token accounts proven to be owned by the accepting signer. The backend's owner projection is advisory; the program performs the authoritative checks.

## Consequences

- A copied or front-run accept transaction cannot be redirected to another caller.
- A target NFT sale changes who may accept an open offer; a specifically addressed offer becomes unfillable until the named taker owns it.
- Destination substitution and account aliasing are program errors, not UI warnings.
- Owner-only controls may be hidden or disabled before connection, but on-chain enforcement remains mandatory.

## Required verification

- Non-owner, wrong named taker, stale-owner, copied transaction, and false destination negative tests.
- Positive test where target ownership legitimately changes and the new owner accepts an open offer.
- Route/wallet/page-context revalidation after the wallet prompt returns.

No live owner or transaction evidence is claimed here.
