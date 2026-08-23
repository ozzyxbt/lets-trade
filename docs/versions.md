# Toolchain versions

Recorded on 2026-08-24 (Asia/Ho_Chi_Minh) from the current build host. A tool is
described as verified only when its command ran or when the build-session evidence
listed in [release-evidence.md](./release-evidence.md) records a successful run.

## Repository pins and observed state

| Component         | Repository pin                                      | Observed state                                                                                                                                                  |
| ----------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js           | `22.23.1` in `.nvmrc`; `>=22 <23` in `package.json` | `node --version` returned `v22.23.1`                                                                                                                            |
| pnpm              | `9.0.5` in `package.json#packageManager`            | Cached executable returned `9.0.5`; lockfile-backed offline frozen installation has passed                                                                      |
| Turborepo         | `2.10.10`                                           | Repo-local executable returned `2.10.10`                                                                                                                        |
| TypeScript        | `5.9.3`                                             | Repo-local executable returned `Version 5.9.3`                                                                                                                  |
| ESLint            | `9.39.4`                                            | Repo-local executable returned `v9.39.4`                                                                                                                        |
| Prettier          | `3.8.5`                                             | Repo-local executable returned `3.8.5`                                                                                                                          |
| Vitest            | `4.1.9`                                             | Repo-local executable returned `vitest/4.1.9 darwin-arm64 node-v22.23.1`                                                                                        |
| WXT               | `0.21.4`                                            | Extension-local executable returned `wxt/0.21.4 darwin-arm64 node-v22.23.1`                                                                                     |
| `@solana/web3.js` | `1.98.4`                                            | Locked on the required 1.x client line                                                                                                                          |
| Host Rust         | `1.89.0` in `rust-toolchain.toml`                   | Workspace-local `rustc` returned `1.89.0`; `rustup` reports the aarch64 Apple toolchain active/default                                                          |
| Host Cargo        | supplied by Rust `1.89.0`                           | Workspace-local `cargo` returned `1.89.0`; locked metadata resolved successfully                                                                                |
| Program MSRV      | `1.84.0` in root `Cargo.toml`                       | Intentionally lower than host Rust because Solana 2.3's embedded SBF compiler uses Rust 1.84                                                                    |
| Anchor CLI/crates | `0.32.1`                                            | Crates are locked; CLI is not installed on the host PATH; official `solanafoundation/anchor:v0.32.1` build passed before the current compact-signature redesign |
| Solana CLI/crates | `2.3.0`                                             | Crates are locked; CLI is not installed on the host PATH; Anchor 0.32.1 recommends Solana 2.3.0                                                                 |
| cargo-audit       | `0.22.2` in CI                                      | CI-only audit tool; not installed on the host PATH                                                                                                              |
| PostgreSQL        | `17.11-alpine3.24`                                  | The Compose service, real Drizzle migration, and gated PostgreSQL tests passed during this build session                                                        |
| Docker            | client `24.0.7`; Compose `2.23.3-desktop.2`         | Both clients verified; the database evidence does not imply the service remains running                                                                         |

Anchor 0.32 requires Rust 1.89 or newer for host-side IDL generation and
recommends Solana 2.3.0. The onchain crate's `rust-version = "1.84.0"` is a
separate compatibility bound for Solana 2.3's embedded SBF compiler:

- <https://www.anchor-lang.com/docs/updates/release-notes/0-32-0>
- <https://www.anchor-lang.com/docs/updates/release-notes/0-32-1>

## Lockfiles and local installation

Both deterministic dependency inputs now exist:

- `pnpm-lock.yaml` uses lockfile format `9.0`. All 11 workspace projects are
  installed, and `pnpm install --frozen-lockfile --offline` has completed
  successfully in this build session.
- `Cargo.lock` is present. Workspace-local Cargo successfully parsed it with
  `cargo metadata --locked --no-deps --format-version 1`.

The normal `pnpm` Corepack shim still fails inside this managed sandbox while
opening Corepack's user-cache metadata. The cached executable used successfully is:

```text
/Users/ozansen/.cache/node/corepack/v1/pnpm/9.0.5/bin/pnpm.cjs
```

Invoke it as `node <path>`. This absolute path is host-specific and is not an
onboarding or CI contract.

Rust was installed inside the ignored workspace-local `.local/` directory. To
use that installation for host-only Cargo checks in this workspace:

```bash
export RUSTUP_HOME="$PWD/.local/rustup"
export CARGO_HOME="$PWD/.local/cargo"
export PATH="$CARGO_HOME/bin:$PATH"
rustc --version
cargo --version
```

`scripts/check-toolchain.mjs` probes `PATH`; it will continue to report the local
Rust tools as missing unless the environment above is active. Anchor, AVM, and
Solana CLI remain absent from the host PATH.

## Other observed host software

| Probe                      | Result                               |
| -------------------------- | ------------------------------------ |
| `npm --version`            | `10.9.8`                             |
| `corepack --version`       | `0.25.2`                             |
| Google Chrome app metadata | `151.0.7922.170`                     |
| Brave Browser app metadata | `151.1.93.137`                       |
| `git --version`            | `git version 2.39.5 (Apple Git-154)` |
| Host                       | `Darwin 24.5.0 arm64`                |

## Deployment and verification caveats

- The program ID in `Anchor.toml` is a generated scaffold identifier. It has not
  been deployed to devnet or mainnet and must not be represented as a deployment.
- The successful official Anchor-container build predates an active transaction
  compact-signature redesign. Re-run every Rust/Anchor gate after that redesign;
  existing `.so` and IDL files are not final release evidence.
- Economic create/accept/cancel extension actions, live indexer RPC/WebSocket
  transport, devnet verification, and end-to-end wallet/localnet coverage remain
  absent.
- `desk-swap` is intended to be the repository root. The current `.git` directory
  is one level above it, so GitHub will not discover
  `desk-swap/.github/workflows/ci.yml` if the parent directory is published as-is.
  Make `desk-swap` the repository root or deliberately relocate repository-wide
  metadata before relying on CI.
- Do not record final artifact hashes, transaction signatures, or test counts
  until the transaction redesign is finished and the final-verification table in
  `docs/release-evidence.md` has been rerun.
