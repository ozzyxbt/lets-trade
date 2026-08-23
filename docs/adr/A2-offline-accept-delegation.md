# ADR A2: Delegation enables offline direct acceptance

Status: **Accepted provisionally**

Date: 2026-08-24

## Source caveat

The authoritative file `/opt/data/forge/EXTENSION_MVP_SPEC.md` is missing. This ADR records assumption A2 from the build brief and remains provisional pending reconciliation.

## Context

The maker should not need to be online when the target owner accepts. Because assets remain in the maker's wallet, the settlement program needs narrowly scoped authority to transfer only the offered sources when all offer checks pass.

## Decision

Offer creation has two maker-authorized actions:

1. Submit token-program approval transactions that delegate each exact give-NFT token account for amount `1` and the optional USDC source for the exact offered amount to the settlement-authority PDA.
2. Sign the canonical offer bytes with the maker wallet.

The assets remain in maker-owned token accounts. The backend receives no signing authority and holds no funds. At fill time the program validates source owner, mint, token program, current delegate, delegated amount, balance, signature, offer state, and destinations before any CPI transfer.

## Consequences

- A transfer, burn, changed balance, revoked/replaced delegate, or incompatible token-account change makes an offer unfillable and should project as `stale`.
- SPL token accounts have one delegate. A new approval can replace an earlier delegate or allowance; the UI must warn and the API may mark dependent offers `at_risk`.
- Cancelling via receipt or minimum nonce is authoritative even if a revoke is not sent. Revoke remains an optional cleanup action.
- Approval success followed by publish failure requires a public-data-only recovery record with “resume publishing” and “revoke approvals” actions.
- Several offers may reference one asset, but execution-time checks and Solana write locks permit at most one state-consuming success.

## Alternatives considered

- Escrow custody: rejected for V1 because it changes custody and UX.
- Maker co-sign at fill time: rejected because it prevents offline direct acceptance.
- Backend signing/custody: prohibited.

## Required verification

- Missing, replaced, and insufficient delegate negative tests.
- Maker-offline localnet E2E flow.
- Competing-fill and shared-source tests proving at most one success.
- Cancellation tests proving safety does not depend on revoke.

Implementation and test completion are not asserted by this ADR.
