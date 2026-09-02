# Toolchain versions

Original toolchain observations were recorded on 2026-08-27 (Asia/Seoul), the
verifier contract was updated on 2026-08-30, and the signer workspace was
updated on 2026-09-02 (Europe/Istanbul) from the current build host. A tool is
described as verified only when its command ran or when the build-session
evidence listed in [release-evidence.md](./release-evidence.md) records a
successful run.

## Repository pins and observed state

| Component         | Repository pin                                      | Observed state                                                                                                                                            |
| ----------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js           | `22.23.1` in `.nvmrc`; `>=22 <23` in `package.json` | `node --version` returned `v22.23.1`                                                                                                                      |
| pnpm              | `9.0.5` in `package.json#packageManager`            | Cached executable returned `9.0.5`; a lockfile-backed frozen installation passed for the root plus all 14 child projects                                  |
| Turborepo         | `2.10.10`                                           | Repo-local executable returned `2.10.10`                                                                                                                  |
| TypeScript        | `5.9.3`                                             | Repo-local executable returned `Version 5.9.3`                                                                                                            |
| ESLint            | `9.39.4`                                            | Repo-local executable returned `v9.39.4`                                                                                                                  |
| Prettier          | `3.8.5`                                             | Repo-local executable returned `3.8.5`                                                                                                                    |
| Vitest            | `4.1.9`                                             | Repo-local executable returned `vitest/4.1.9 darwin-arm64 node-v22.23.1`                                                                                  |
| WXT               | `0.21.4`                                            | Extension-local executable returned `wxt/0.21.4 darwin-arm64 node-v22.23.1`                                                                               |
| `@solana/web3.js` | `1.98.4`                                            | Locked on the required 1.x client line                                                                                                                    |
| Host Rust         | `1.89.0` in `rust-toolchain.toml`                   | Workspace-local `rustc` returned `1.89.0`; `rustup` reports the aarch64 Apple toolchain active/default                                                    |
| Host Cargo        | supplied by Rust `1.89.0`                           | Workspace-local `cargo` returned `1.89.0`; locked metadata resolved successfully                                                                          |
| Program MSRV      | `1.84.0` in root `Cargo.toml`                       | Intentionally lower than host Rust because Solana 2.3's embedded SBF compiler uses Rust 1.84                                                              |
| Anchor CLI/crates | `0.32.1`                                            | Crates are locked; CLI is not installed on the host PATH; two clean official `solanafoundation/anchor:v0.32.1` builds passed with byte-identical outputs  |
| Solana CLI/crates | `2.3.0`                                             | Crates are locked; native `solana` and `solana-test-validator` 2.3.0 are installed below ignored `.local/tooling/agave-v2.3.0`; they are not on host PATH |
| SPL Token CLI     | `5.3.0`                                             | Native `spl-token` 5.3.0 is supplied by the same ignored workspace-local Agave bundle                                                                     |
| cargo-audit       | `0.22.2` in CI                                      | CI-only audit tool; not installed on the host PATH                                                                                                        |
| PostgreSQL        | `17.11-alpine3.24`                                  | The Compose service, real Drizzle migration, and gated PostgreSQL tests passed during this build session                                                  |
| Docker            | client `24.0.7`; Compose `2.23.3-desktop.2`         | Both clients verified; the database evidence does not imply the service remains running                                                                   |

Anchor 0.32 requires Rust 1.89 or newer for host-side IDL generation and
recommends Solana 2.3.0. The onchain crate's `rust-version = "1.84.0"` is a
separate compatibility bound for Solana 2.3's embedded SBF compiler:

- <https://www.anchor-lang.com/docs/updates/release-notes/0-32-0>
- <https://www.anchor-lang.com/docs/updates/release-notes/0-32-1>

## Lockfiles and local installation

Both deterministic dependency inputs exist:

- `pnpm-lock.yaml` uses lockfile format `9.0`. The workspace now contains the
  root plus 14 child projects, including `@desk/deployment-verifier`,
  `@desk/localnet-p0`, `@desk/wallet-transport`, and `@desk/signer`. All 15
  projects are installed, and the pinned pnpm executable completed a frozen
  installation with lockfile integrity enforced and WXT postinstall preparation
  successful. The exact local gate matrix is recorded in the release evidence.
  The current local production-audit request timed out, and the prior moderate
  transitive UUID advisory remains documented there. The two-document signer
  continuation needs its own green pull-request run before merge, followed by a
  green `main` run.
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
Rust tools as missing unless the environment above is active. Anchor and AVM
remain absent from the host PATH.

The macOS arm64 localnet helper installs the official Agave 2.3.0 archive only
after verifying SHA-256
`dad301dc7b77a93093efc921c602b05397ec8f8c35195940417b3dcc28124d74`:

```bash
pnpm localnet:toolchain:install
```

The resulting `solana`, `solana-test-validator`, and `spl-token` binaries live
under ignored `.local/tooling/agave-v2.3.0/bin`; the helper does not mutate the
host PATH. Other platforms must provide the same versions and set
`DESK_SOLANA_BIN_DIR` explicitly.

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
- The read-only deployment verifier runs under the repository's pinned Node
  22/pnpm 9.0.5 environment and uses the locked `@solana/web3.js` 1.98.4 and
  Zod 3.25.76 dependencies. `verify:localnet` and `verify:devnet` fix the
  selected cluster and reject mainnet; they do not install or invoke a Solana or
  Anchor CLI, access an authority keypair, or mutate chain state.
- Verifier output records repeated, byte-stable finalized RPC observations over
  a non-regressing slot window, not an atomic single-slot snapshot. ProgramData's
  serialized slot is the loader's latest deployment/upgrade slot, not proof of
  the initial deployment transaction. Local `.so` and raw IDL inputs are
  mandatory for passing evidence and add executable-byte plus narrow
  address/name/discriminator correlation only; they do not establish a reproducible
  source-to-deployment chain, a deployed IDL, issuer provenance, explorer
  evidence, or economic E2E.
- Two clean official Anchor-container builds produced byte-identical checkpoint
  outputs. Their exact hashes and sizes are recorded in
  [release-evidence.md](./release-evidence.md); they are not deployment-backed or
  signed release artifacts.
- The native disposable local-validator harness now retains packet/account/CU,
  finalized settlement and negative-case, exact frozen-ALT, and restart evidence
  for a local P0 candidate. It is not deployment or release evidence; economic
  browser-wallet E2E, WebSocket/live asset ingestion, devnet verification, and
  explorer evidence remain absent.
- The browser integration installs a route watcher only. It does not install a
  persistent or one-shot page-world wallet command path. Trusted wallet
  transport remains fail-closed, and the verified Chrome for Testing and Brave
  suites are read-only.
- `desk-swap` is the Git repository root, its private origin is
  `ozzyxbt/desk-swap`, and GitHub can discover the workflow at
  `.github/workflows/ci.yml` after push.
