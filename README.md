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
program, deterministic frozen-ALT/v0 builders, extension-private exact-bound
transaction recovery state with a 24-hour usability cap, finalized extension
preflight/composer views, a default-off trusted-signer protocol plus inert
configured-build session/external-message runtime, versioned workflow-bound
proof-session correlation, an undeployed inert two-document signer scaffold,
default-off ALT/offer/lifecycle UI adapters, and a disposable native
local-validator proof harness.

The following required paths are not complete:

- a separately authenticated Desk-controlled wallet transport; marketplace
  page-world providers are rejected, the signer scaffold contains no provider,
  and all wallet/economic actions fail closed;
- production-enabled trusted signing plus fully restart-recoverable create,
  accept, cancel, API-write, and indexer-convergence flows; the current UI
  adapters remain default-off and have no real wallet/provider invocation;
- a real-browser wallet/local-validator economic E2E (the native harness proves
  program/client transactions but does not exercise a browser wallet);
- WebSocket/confirmed low-latency indexing, live asset ingestion, provider
  failover, and deployment-backed disconnect/restart, lag, and indexer
  convergence evidence;
- real devnet deployment or explorer verification;
- a non-placeholder deployed program ID and deployment-backed release artifacts.

The current program ID is a non-deployed scaffold identifier. Mainnet deployment
is outside this build's scope.

## Trust boundaries

- Marketplace DOM and page JavaScript are untrusted.
- No wallet command crosses marketplace page world. Route signals are untrusted;
  signing remains unavailable until ADR A12's deployment, authentication, and
  browser-wallet evidence gates are complete.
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
[threat model](docs/threat-model.md) before changing economic behavior. The
current implementation checklist is in
[Extension MVP TODO](docs/extension-mvp-todo.md).

## Repository layout

```text
apps/extension       WXT MV3 side-panel extension
apps/api             Fastify discovery/API service
apps/indexer         event projection and reconciliation core
apps/signer          undeployed inert two-document trusted-signer scaffold
packages/domain      browser-safe schemas, state machine, and canonical encoding
packages/db          Drizzle schema, migrations, and repositories
packages/solana-client  PDA and transaction client utilities
packages/deployment-verifier read-only localnet/devnet deployment observation
packages/localnet-p0 disposable native Agave lifecycle/benchmark harness
packages/wallet-transport default-off trusted signer protocol/coordinator primitives
programs/desk_settlement Anchor settlement program
docs                 decisions, protocol, operations, and evidence
```

## Prerequisites

- Node.js `22.23.1` and pnpm `9.0.5`
- Docker and Docker Compose for PostgreSQL
- Rust `1.89.0` for host Cargo/IDL work
- Anchor `0.32.1` with Solana CLI `2.3.0`, or the official
  `solanafoundation/anchor:v0.32.1` image
- Chrome 116+ or a compatible Brave version for extension work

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
pnpm dev:signer
pnpm --filter @desk/extension dev
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
```

The native macOS-arm64 local-validator proof uses a checksum-pinned Agave 2.3.0
bundle under the ignored `.local/` directory:

```bash
pnpm localnet:toolchain:install
pnpm test:p0:localnet
```

Its full machine report remains ignored because it contains disposable local
addresses and signatures. A sanitized candidate summary is tracked at
`packages/localnet-p0/evidence/localnet-p0-summary.json`.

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
ID and requires HTTPS API/RPC endpoints. Do not invent those values:

```bash
WXT_PUBLIC_API_URL=https://your-api.example \
WXT_PUBLIC_SOLANA_RPC_HTTP=https://your-devnet-rpc.example \
WXT_PUBLIC_PROGRAM_ID=your_deployed_program_id \
pnpm package:extension:devnet
```

Endpoint paths (for example an API prefix or RPC project path) are preserved in
the application. Host permissions and CSP use only their origins. Credentials,
query parameters, fragments, and wildcard hosts remain forbidden in public
endpoint configuration.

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
The exact current tree passed local lint, typecheck, tests, and build for the
root plus 14 child projects (15 total), including the inert two-document signer
and its focused real-Chromium fragment-hygiene test. The exact counts, current
extension package digest, and narrower browser-evidence limits are recorded in
the evidence file. This continuation still requires its own green pull-request
workflow, including dependency and secret scans, followed by a green `main`
workflow after merge.
