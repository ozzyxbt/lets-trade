# Let's Trade (Desk Swap Protocol)

**Let's Trade** (built on the open-source **Desk Swap** protocol) is a non-custodial Solana atomic swap protocol and embeddable SDK/widget suite for vaulted TCG collectibles (graded Pokémon, Magic, One Piece, sports slabs, and other allowlisted Metaplex NFTs).

Any TCG marketplace can integrate Desk Swap directly into its own card detail pages — either **contract-only** (no backend required), via **headless TypeScript/React hooks** (keeping 100% custom UI), or with a **5-minute drop-in React panel or Shadow-DOM Web Component** (`<desk-swap-widget>`).

## Why Desk Swap?

- **Atomic all-or-nothing settlement**: Trade 1–N vaulted cards + optional maker-funded USDC for a target vaulted card in a **single Solana v0 transaction**. Either every leg settles together or the entire transaction rolls back.
- **0% V1 protocol fees & non-custodial**: Desk Swap holds no wallet private keys, signing authority, user funds, or physical cards. Works with any Solana wallet adapter (`@solana/wallet-adapter-react`, Wallet Standard, Phantom, Backpack, Solflare, Privy, Dynamic).
- **Drop-in contract-scoped service**: A marketplace installs `@desk/sdk` or `@desk/widget`, specifies only its own verified collection/contract addresses (`collections`) and `cardUrlTemplate` (e.g. `https://yourmarket.com/cards/{mint}`), and Desk Swap automatically surfaces only NFTs from those contracts while routing every card click straight back to the host marketplace.
- **Open discovery & self-hostable**: Connect to a hosted discovery API or self-host `apps/api`, `apps/indexer`, and PostgreSQL for your own marketplace with `ALLOWED_ORIGINS`.

## Three Ways TCG Marketplaces Integrate

| Tier                        | Best For                                                                                                    | Packages                                                                                  |
| --------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| **1. Contract-Only**        | Marketplaces with their own backend & UI that just want trustless Solana atomic settlement                  | `programs/desk_settlement` + `@desk/sdk` (or `@desk/solana-client`)                       |
| **2. Headless SDK / Hooks** | Marketplaces with a custom design system that want canonical encoding, ALT/v0 tx building & offer discovery | `@desk/sdk` + `@desk/widget` (`DeskSwapProvider`, `useAssetOffers`, `useDeskSwapActions`) |
| **3. Drop-in Widget**       | 5-minute embed on any React, Next.js, Vue, Svelte, Shopify, or plain HTML card page                         | `@desk/widget` (`<DeskSwapPanel />` or `<desk-swap-widget>`)                              |

See the full **[TCG Marketplace Integration Guide](docs/marketplace-integration.md)** for copy-paste examples, CSS theming variables, and self-hosting instructions.

## Repository Layout

```text
programs/desk_settlement     Solana Anchor atomic settlement program (MIT)
packages/domain              Browser-safe canonical V1 binary encoder, schemas & state machine
packages/solana-client       Deterministic PDA, Ed25519 envelope, frozen ALT & v0 tx builders
packages/api-client          Typed discovery API client & signed write intents
packages/sdk                 Framework-agnostic marketplace SDK (contract-only & API modes)
packages/widget              React provider, headless hooks, <DeskSwapPanel />, <desk-swap-widget>
packages/ui                  Shared protocol copy & disclosure constants
packages/db                  Drizzle PostgreSQL schema, migrations & repositories
packages/config              Environment validation helpers
packages/deployment-verifier Read-only localnet/devnet deployment verification CLI
packages/localnet-p0         Disposable native Agave lifecycle & packet-size benchmark harness
apps/api                     Self-hostable Fastify offer discovery API
apps/indexer                 Finalized Solana event indexer & reconciler
examples/marketplace-demo    Interactive TCG card page demo (Widget, Web Component, Headless SDK)
docs                         Protocol spec, integration guide, ADRs, threat model & runbook
```

## Quick Start

### Prerequisites

- Node.js `22.x` and `pnpm 9.0.5`
- Docker & Docker Compose (for local PostgreSQL)
- Rust `1.89.0`, Anchor `0.32.1`, and Solana CLI `2.3.0` (or `solanafoundation/anchor:v0.32.1`) for on-chain builds

### Install & Run the Reference Marketplace Demo

```bash
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env
pnpm build
pnpm dev:demo
```

Open `http://localhost:5173` to explore the interactive **VaultCards** demo marketplace switching live between:

1. `<DeskSwapPanel />` (React drop-in widget)
2. `<desk-swap-widget>` (Shadow-DOM Web Component)
3. Headless `@desk/sdk` custom UI

### Run Quality Gates & Services

```bash
pnpm check            # format, lint, typecheck, unit tests, and build
pnpm db:up            # start local PostgreSQL (loopback only)
pnpm db:migrate       # apply Drizzle migrations
pnpm dev:api          # run discovery API on http://127.0.0.1:8787
pnpm dev:indexer      # run finalized Solana event indexer
```

### Anchor Program Build & Verification

```bash
docker run --rm \
  --volume "$PWD:/workdir" \
  --workdir /workdir \
  solanafoundation/anchor:v0.32.1 \
  anchor build
```

Verify a deployed localnet or devnet instance (read-only, fail-closed):

```bash
pnpm verify:localnet
pnpm verify:devnet
```

## Current Status & Trust Boundaries

- **Cluster scope**: Targets `localnet` and `devnet`. The program ID in `Anchor.toml` is a non-deployed scaffold identifier — deploy your own program keypair and run `anchor keys sync` before use. Mainnet deployment requires an independent security audit, separate authority controls, and full verification evidence.
- **On-chain enforcement**: `desk_settlement.fill_offer` is the sole economic security boundary (verifying maker Ed25519 signature via the preceding Ed25519 precompile instruction, allowlist entries, expiry clock, maker minimum nonce, fill/cancel receipts, and checked SPL token transfers).
- **Exact amounts**: Token quantities always cross TypeScript boundaries as canonical decimal strings or `bigint`, never JavaScript floating-point numbers.
- **Physical cards**: Desk Swap never custodies, ships, grades, or redeems physical TCG cards.

Read [docs/offer-protocol.md](docs/offer-protocol.md), [docs/threat-model.md](docs/threat-model.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md) before modifying economic behavior.

## License

MIT — see [LICENSE](LICENSE).
