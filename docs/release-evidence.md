# Release evidence

Snapshot date: 2026-08-24 (Asia/Ho_Chi_Minh).

This file distinguishes environment/bootstrap evidence from release evidence.
The settlement transaction is undergoing a compact-signature redesign, so no
current artifact hash, test count, or generated IDL is declared final.

## Verified setup evidence

| Area                        | Evidence                                                                                         | Recorded result                                                     | Release interpretation                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| JavaScript dependency graph | `pnpm-lock.yaml`; `pnpm install --frozen-lockfile --offline`                                     | Passed for all 11 workspace projects during this build session      | Dependencies are reproducible from the populated offline store; this is not a final application test |
| JavaScript tools            | Repo-local Turbo, TypeScript, ESLint, Prettier, Vitest, and WXT version probes                   | Exact pinned versions executed successfully; see `docs/versions.md` | Tool availability verified                                                                           |
| Rust dependency graph       | `Cargo.lock`; workspace-local `cargo metadata --locked --no-deps --format-version 1`             | Passed                                                              | Lockfile is usable; this does not revalidate the changing transaction implementation                 |
| Host Rust                   | Workspace-local `rustc --version` and `cargo --version`                                          | Both returned `1.89.0`                                              | Suitable for host Cargo and Anchor IDL work                                                          |
| Program compatibility bound | Root `Cargo.toml`                                                                                | MSRV is `1.84.0` for Solana 2.3's embedded SBF compiler             | Host and SBF compiler versions are intentionally distinct                                            |
| Anchor build checkpoint     | Official `solanafoundation/anchor:v0.32.1` image                                                 | Build succeeded before compact-signature redesign began             | Historical checkpoint only; rerun required                                                           |
| PostgreSQL migration        | PostgreSQL `17.11-alpine3.24`; `pnpm db:migrate`                                                 | Real migration succeeded during this build session                  | Database bootstrap verified for the current migration set                                            |
| PostgreSQL repository tests | `DESK_RUN_POSTGRES_TESTS=1`, a disposable `TEST_DATABASE_URL`, and `pnpm --filter @desk/db test` | Gated real-Postgres tests succeeded during this build session       | Must be rerun after any affected schema/repository change                                            |
| Extension bundle policy     | `scripts/package-extension.mjs` and current local package output                                 | Local output exists; CI now runs the local policy gate after build  | Do not treat the current ZIP or its hash as final during redesign                                    |

No secrets, private key material, transaction signatures, or raw wallet payloads
belong in this file.

## Known non-evidence and missing scope

- `7b65PDRrqdsUuuAfcyBytzRUEVWae8kegi5Fyp1qJx6j` is a scaffold program ID,
  not proof of a localnet, devnet, or mainnet deployment.
- Existing program `.so`, IDL, extension ZIP, and generated client files predate
  completion of the active transaction redesign. Their hashes are intentionally
  omitted.
- Economic create/accept/cancel extension actions are absent.
- Live indexer RPC/WebSocket subscription, gap recovery transport, and backfill
  wiring are absent.
- Playwright wallet/localnet E2E, devnet deployment, `verify:devnet`, explorer
  transaction evidence, and Chrome/Brave release smoke evidence are absent.
- The current workflow lives at `desk-swap/.github/workflows/ci.yml`, while the
  actual Git root is the parent directory. GitHub will not discover it until
  `desk-swap` is used as repository root or metadata is deliberately moved.
- No marketplace partnership, custody, fulfillment, fair-value guarantee,
  cross-chain support, or mainnet readiness has been established.

## Final verification — update after transaction redesign

Every row below is intentionally pending. The root agent should replace the
status and evidence fields only after running the command against the final tree.
Do not carry forward counts or hashes from an earlier design.

| Gate                           | Final command/evidence                                                         | Status      | Final evidence |
| ------------------------------ | ------------------------------------------------------------------------------ | ----------- | -------------- |
| Clean frozen install           | `pnpm install --frozen-lockfile` from a clean dependency state                 | **PENDING** | —              |
| Formatting                     | `pnpm format:check` and `cargo fmt --all -- --check`                           | **PENDING** | —              |
| Lint/static analysis           | `pnpm lint`, `pnpm lint:root`, and locked Clippy with warnings denied          | **PENDING** | —              |
| Type safety                    | `pnpm typecheck`                                                               | **PENDING** | —              |
| JavaScript tests               | `pnpm test`                                                                    | **PENDING** | —              |
| Workspace build                | `pnpm build`                                                                   | **PENDING** | —              |
| Local extension policy package | `pnpm package:extension:local`                                                 | **PENDING** | —              |
| Rust tests                     | `cargo test --workspace --all-features --locked`                               | **PENDING** | —              |
| Anchor/SBF build               | official `solanafoundation/anchor:v0.32.1` build                               | **PENDING** | —              |
| Deterministic IDL              | two clean Anchor builds with matching IDL digest                               | **PENDING** | —              |
| PostgreSQL migration/tests     | real migration plus gated repository tests on a disposable database            | **PENDING** | —              |
| Extension E2E                  | Playwright persistent-context maker/owner localnet critical path               | **PENDING** | —              |
| Devnet deployment verification | non-placeholder program ID, deployment/config checks, and explorer transaction | **PENDING** | —              |
| Release artifacts              | final `.so`, IDL, generated client, and extension ZIP hashes                   | **PENDING** | —              |

Until the required rows pass, this repository is an implementation checkpoint,
not a release candidate.
