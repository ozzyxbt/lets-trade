# ADR A6: Require localnet and devnet; exclude mainnet deployment

Status: **Accepted provisionally**

Date: 2026-08-24

## Source caveat

The named source `/opt/data/forge/EXTENSION_MVP_SPEC.md` is missing. This ADR records assumption A6 from the build brief and remains provisional.

## Context

The MVP needs deterministic local testing and a public test environment, while a mainnet program carrying upgrade, token-transfer, allowlist, and incident-response risk requires a higher assurance bar.

## Decision

Localnet and devnet are mandatory build targets. Mainnet deployment is not part of the MVP and must not be performed under this decision.

Cluster identity is not a display-only configuration. The canonical offer binds the exact 32-byte genesis hash and program ID. API records, transaction builders, explorer links, RPC checks, and wallet review must agree on the active cluster.

## Consequences

- Localnet supplies deterministic fixtures, mint helpers, and destructive reset workflows.
- Devnet supplies deployment, wallet, RPC, packaging, and indexer smoke evidence.
- Production wallets must not be used in test flows.
- A mainnet proposal requires a new decision covering an independent program audit, authority/multisig controls, monitoring/SLOs, privacy/legal/branding review, allowlist governance, and incident drills.
- Program ID, genesis hash, deploy slot, USDC mint, and explorer transaction links remain blank until observed and verified; they are not chosen in documentation.

## Required verification

- Cross-cluster and wrong-program signature rejection tests.
- Localnet clean bootstrap and complete E2E.
- Devnet executable/program-data, config PDA, fee `0`, pause, allowlist, simulation, and package verification.

This ADR contains no deployment or release evidence.
