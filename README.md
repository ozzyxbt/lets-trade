# Desk Swap

Desk Swap is a Solana-first Chrome/Brave Manifest V3 side-panel extension for
discovering and atomically settling offers on allowlisted vaulted collectibles.
It targets Collector Crypt and Phygitals asset pages without claiming marketplace
affiliation or taking custody of assets or physical cards.

## Current status

This repository is an implementation checkpoint, not a release-ready MVP. It
currently contains the monorepo foundation, canonical domain protocol primitives,
marketplace adapters and a disconnected read path, signed lifecycle API/database
endpoints, finalized HTTP indexer backfill, a compact-signature Anchor settlement
program, and deterministic v0/Address Lookup Table review primitives.

The following required paths are not complete:

- economic create, accept, and cancel actions in the extension;
- a non-page-observable one-shot wallet invocation path (the persistent page
  bridge was removed and wallet actions fail closed);
- ALT submission/persistence/recovery, validator compute benchmarks, simulation,
  send/confirmation, and indexer-convergence wiring;
- WebSocket/confirmed low-latency indexing, live asset ingestion, provider
  failover, and a local-validator restart/disconnect integration test;
- local-validator transaction/browser-wallet E2E and real devnet deployment or
  explorer verification;
- a non-placeholder deployed program ID and deployment-backed release artifacts.

The current program ID is a non-deployed scaffold identifier. Mainnet deployment
is outside this build's scope.

## Trust boundaries

- Marketplace DOM and page JavaScript are untrusted.
- No persistent page-world wallet command bridge is installed; route signals are
  untrusted and signing remains unavailable in this checkpoint.
- An extracted mint is not economically actionable until RPC and allowlist checks
  succeed.
- The backend is a discovery/projection service. It holds no wallet private keys,
  signing authority, or user funds.
- Token amounts use strings or integer types, never JavaScript floating-point
  numbers.
- V1 fees remain zero, and every accepted offer must settle all legs in one Solana
  transaction or fail as a whole.
- Oracle values are advisory only; missing data must remain missing rather than be
  invented.

See [product constraints](docs/product-constraints.md), the
[offer protocol](docs/offer-protocol.md), and the
[threat model](docs/threat-model.md) before changing economic behavior.

## Repository layout

```text
apps/extension       WXT MV3 side-panel extension
apps/api             Fastify discovery/API service
apps/indexer         event projection and reconciliation core
packages/domain      browser-safe schemas, state machine, and canonical encoding
packages/db          Drizzle schema, migrations, and repositories
packages/solana-client  PDA and transaction client utilities
programs/desk_settlement Anchor settlement program
docs                 decisions, protocol, operations, and evidence
```

## Prerequisites

- Node.js `22.23.1` and pnpm `9.0.5`
- Docker and Docker Compose for PostgreSQL
- Rust `1.89.0` for host Cargo/IDL work
- Anchor `0.32.1` with Solana CLI `2.3.0`, or the official
  `solanafoundation/anchor:v0.32.1` image
- Chrome or Brave for extension work

Exact observed versions and host-local tool notes are in
[docs/versions.md](docs/versions.md).

## Install and basic checks

```bash
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env
pnpm test:foundation
pnpm build
```

The managed build host has a Corepack cache-permission issue. Its verified cached
pnpm path is documented in `docs/versions.md`; it is not portable to other hosts.

Common development commands:

```bash
pnpm dev:api
pnpm dev:indexer
pnpm --filter @desk/extension dev
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
```

## PostgreSQL

The Compose file starts PostgreSQL only; the Solana validator remains a host tool.

```bash
pnpm db:up
pnpm db:migrate
```

The real PostgreSQL suite is intentionally gated:

```bash
DESK_RUN_POSTGRES_TESTS=1 \
TEST_DATABASE_URL=postgresql://desk:desk@127.0.0.1:5432/desk \
pnpm --filter @desk/db test
```

Use only disposable local/test databases with the gated suite.

## Extension packaging

The local packaging command builds a Chrome MV3 ZIP and enforces the permission,
host-pattern, CSP, output-file, and server-secret exclusion policy:

```bash
pnpm package:extension:local
```

Devnet packaging deliberately refuses a missing, malformed, or scaffold program
ID and requires HTTPS API/RPC origins. Do not invent those values:

```bash
WXT_PUBLIC_API_URL=https://your-api.example \
WXT_PUBLIC_SOLANA_RPC_HTTP=https://your-devnet-rpc.example \
WXT_PUBLIC_PROGRAM_ID=your_deployed_program_id \
pnpm package:extension:devnet
```

This packaging gate validates bundle policy; it does not prove that the currently
absent economic actions or E2E flows work.

## Anchor build

The official pinned container is the reproducible SBF/IDL build environment. A
successful build is evidence only for the exact tested tree; it is not deployment
or economic E2E evidence. Run:

```bash
docker run --rm \
  --volume "$PWD:/workdir" \
  --workdir /workdir \
  solanafoundation/anchor:v0.32.1 \
  anchor build
```

The host toolchain is Rust 1.89, while the program manifest declares MSRV 1.84 for
Solana 2.3's embedded SBF compiler. Do not raise that MSRV without verifying an
SBF build.

## Evidence and CI placement

[docs/release-evidence.md](docs/release-evidence.md) records the exact verified
checkpoint commands, test counts, browser runs, and artifact digests. Those
results establish reproducibility for the tested tree, not release readiness.

`desk-swap` is the actual Git repository root and is published privately at
`ozzyxbt/desk-swap`; GitHub discovers `.github/workflows/ci.yml` at that root.
The local frozen install used a reachable package mirror; the official-registry
[GitHub workflow run](https://github.com/ozzyxbt/desk-swap/actions/runs/32928506930)
also passed. Do not infer release readiness from workflow success alone.
