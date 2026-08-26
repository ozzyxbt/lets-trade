# Release evidence

Snapshot date: 2026-08-26 (Asia/Seoul).

This file records the final local verification checkpoint for the current tree.
The results and digests below are reproducibility evidence for that exact tree;
they are not deployment evidence and do not make the project release-ready.

## Verified checkpoint

| Gate                                | Command or scope                                                                    | Recorded result                                                                                                                                                                                                                      |
| ----------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Frozen JavaScript install           | `pnpm install --frozen-lockfile`                                                    | Passed for all 11 workspace projects locally with lockfile integrity enforced and again against the official registry in [GitHub Actions run 32928506930](https://github.com/ozzyxbt/desk-swap/actions/runs/32928506930).            |
| Formatting                          | `pnpm format:check`; `cargo fmt --all -- --check`                                   | Passed.                                                                                                                                                                                                                              |
| Workspace lint                      | All 10 workspace lint gates                                                         | Passed.                                                                                                                                                                                                                              |
| Workspace type safety               | All 10 workspace typecheck gates                                                    | Passed.                                                                                                                                                                                                                              |
| Workspace build                     | All 10 workspace build gates                                                        | Passed.                                                                                                                                                                                                                              |
| JavaScript tests                    | Workspace Vitest suites, then `pnpm test:foundation`                                | 186 passed and 6 conditional tests skipped in the normal run, followed by 7/7 foundation tests. The skips were 1 live Solana-validator API test and 5 database PostgreSQL tests; the database tests were exercised separately below. |
| PostgreSQL migration and repository | Real PostgreSQL migration; gated `@desk/db` suite against a disposable database     | Fresh and upgrade migrations passed; the database command passed 17/17 tests: 12 memory-repository and 5 PostgreSQL-gated tests.                                                                                                     |
| Browser integration                 | Playwright persistent-context read-only suite                                       | Chrome for Testing 4/4 and current Brave 4/4. These tests do not invoke a wallet or submit an economic transaction.                                                                                                                  |
| Local extension package             | `pnpm package:extension:local`                                                      | Policy gate passed and produced `apps/extension/.output/deskextension-0.1.0-chrome.zip`; SHA-256 `253b46fc3cbf04f54cffca7a3cda9318ac2f3be091e0e23ed4736943c375c357`.                                                                 |
| Rust static and unit gates          | Locked Rust formatting, Clippy with warnings denied, workspace tests, and IDL check | Formatting, Clippy, and IDL check passed; 20/20 Rust tests passed.                                                                                                                                                                   |
| Reproducible Anchor build           | Two clean builds using official `solanafoundation/anchor:v0.32.1`                   | Both builds passed and produced byte-identical program, IDL, and generated TypeScript outputs.                                                                                                                                       |
| GitHub CI                           | Push run `32928506930`                                                              | All four jobs passed: JavaScript/PostgreSQL/package/audit, unpacked Chrome E2E, Anchor/Rust audit, and secret scan. Its non-fatal hidden-directory artifact warning led to the upload-policy fix in this checkpoint.                 |

The 186 normal-run JavaScript tests break down as follows:

| Package               |  Passed | Skipped in normal run |
| --------------------- | ------: | --------------------: |
| `@desk/domain`        |      44 |                     0 |
| `@desk/solana-client` |      39 |                     0 |
| `@desk/extension`     |      28 |                     0 |
| `@desk/api`           |      27 |                     1 |
| `@desk/indexer`       |      26 |                     0 |
| `@desk/db`            |      12 |                     5 |
| `@desk/api-client`    |       7 |                     0 |
| `@desk/config`        |       3 |                     0 |
| **Total**             | **186** |                 **6** |

## Checkpoint artifact digests

These are hashes of the verified checkpoint outputs, not signed release
artifacts and not proof that the scaffold program ID was deployed.

| Artifact                    |          Size | SHA-256                                                            |
| --------------------------- | ------------: | ------------------------------------------------------------------ |
| Anchor program `.so`        | 514,192 bytes | `11c3be69cf63d16826ea5fa95f006150276ae09ffe787a3d1be348a78c872c4d` |
| Anchor IDL                  |  22,944 bytes | `35354efa0b8c040931dc9cf262bd78d28815c8ee54f8d40c43b0441da712755c` |
| Generated TypeScript client |  23,120 bytes | `5279db70f99291008b1e3c1167f86388f0d5ad31e03064b6955c9b1d46e0840d` |
| Chrome MV3 extension ZIP    | 259,710 bytes | `253b46fc3cbf04f54cffca7a3cda9318ac2f3be091e0e23ed4736943c375c357` |

## Known non-evidence and missing scope

- `7b65PDRrqdsUuuAfcyBytzRUEVWae8kegi5Fyp1qJx6j` remains a scaffold program
  ID. No localnet, devnet, or mainnet deployment is established by these builds.
- Economic create, accept, and cancel wallet actions remain disabled in the
  extension. The page integration installs a route watcher only; it exposes no
  persistent wallet command bridge.
- The browser suites are read-only. There is no local-validator wallet or
  transaction E2E, validator compute maximum, simulation/send/confirmation
  proof, or indexer-convergence proof.
- ALT review primitives exist, but ALT submission, persistence, and recovery are
  not verified end to end.
- WebSocket ingestion, live asset ingestion, and provider failover remain
  incomplete.
- There is no devnet deployment, `verify:devnet` result, explorer transaction,
  or deployment-backed release artifact.
- The local frozen install used a reachable package mirror. The linked GitHub
  Actions run repeated the frozen install and production audit against the
  official package registry.
- The Git repository root is `desk-swap`, its private origin is
  `ozzyxbt/desk-swap`, and `.github/workflows/ci.yml` is discoverable from that
  root. Workflow placement is not release evidence.
- No marketplace partnership, custody, fulfillment, fair-value guarantee,
  cross-chain support, or mainnet readiness has been established.

No secrets, private key material, transaction signatures, or raw wallet payloads
belong in this file.
