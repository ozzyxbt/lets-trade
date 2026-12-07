# Contributing to Desk Swap

Thank you for contributing to Desk Swap! This repository is an open-source, non-custodial Solana atomic swap protocol and embeddable SDK/widget suite for vaulted TCG collectibles.

## Prerequisites

- Node.js `22.x` and `pnpm 9.0.5`
- Docker & Docker Compose (for local PostgreSQL tests)
- Rust `1.89.0` (host Cargo/IDL) and Anchor `0.32.1` + Solana CLI `2.3.0` (or `solanafoundation/anchor:v0.32.1`) for on-chain program changes

## Local setup

```bash
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env
pnpm check
```

To try the reference TCG marketplace integration demo locally:

```bash
pnpm dev:demo
```

## Protocol & Security Invariants

Before modifying `programs/desk_settlement`, `packages/domain`, `packages/solana-client`, or `packages/sdk`, review [docs/offer-protocol.md](docs/offer-protocol.md) and [docs/threat-model.md](docs/threat-model.md). Every pull request must preserve:

1. **All-or-nothing atomic settlement**: Every NFT and optional USDC leg settles in one Solana transaction or rolls back completely.
2. **Exact integer arithmetic**: Token amounts cross TypeScript boundaries as canonical decimal strings or `bigint` — never JavaScript `number`.
3. **Canonical V1 binary signing**: Offers are signed over the exact 48-byte `DESK_OFFER_HASH\x01 || SHA256(canonical_bytes)` envelope, never JSON.
4. **Zero custody / zero V1 fees**: Neither the SDK nor the discovery API holds user private keys, signing authority, funds, or physical cards; V1 protocol fees remain `0`.
5. **No fabricated deployment metadata**: Never commit private keys, real credentials, or unverified program IDs.

## Submitting a Pull Request

1. Create a focused feature branch from `main`.
2. Add or update unit tests covering your changes.
3. Run the full quality gate locally:
   ```bash
   pnpm check
   ```
   If you modified Rust code under `programs/`, also run:
   ```bash
   pnpm cargo:fmt
   pnpm cargo:clippy
   cargo test --workspace --all-features --locked
   ```
4. Open a pull request using the PR template and link any relevant issues or ADRs.
