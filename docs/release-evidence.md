# Release evidence

Snapshot date: 2026-08-27 (Asia/Seoul).

This file records the final local verification checkpoint for the current tree.
The results and digests below are reproducibility evidence for that exact tree;
they are not deployment evidence and do not make the project release-ready.

## Verified checkpoint

| Gate                                | Command or scope                                                                    | Recorded result                                                                                                                                                                                                                                                                                                      |
| ----------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frozen JavaScript install           | Pinned pnpm 9.0.5, `install --frozen-lockfile`                                      | Passed for the root plus all 12 child projects. The lockfile was current, 441 current-platform packages were linked, and the WXT postinstall prepare completed.                                                                                                                                                      |
| Formatting                          | Full Prettier check; locked Rust formatting                                         | Passed.                                                                                                                                                                                                                                                                                                              |
| Workspace lint                      | All 12 child-project lint gates plus root scripts/config                            | Passed after the frozen relink.                                                                                                                                                                                                                                                                                      |
| Workspace type safety               | All 12 child-project typecheck gates                                                | Passed after the frozen relink.                                                                                                                                                                                                                                                                                      |
| Workspace build                     | All 12 child-project build gates                                                    | Passed after the frozen relink.                                                                                                                                                                                                                                                                                      |
| JavaScript tests                    | All workspace Vitest suites, then foundation smoke tests                            | 383 passed and 6 conditional tests skipped, followed by 7/7 foundation tests. The skips were 1 live Solana-validator API gate and 5 PostgreSQL-gated database tests.                                                                                                                                                 |
| PostgreSQL migration and repository | Real PostgreSQL 17 migration; gated `@desk/db` suite on fresh and upgrade paths     | The immediately preceding checkpoint passed fresh and populated-upgrade migrations plus 17/17 real-database tests. No database source, schema, migration, or lock dependency changed in this continuation; the real-database command was not rerun after the signer/UI-only changes.                                 |
| Browser integration                 | Playwright persistent-context read-only suite                                       | Chrome for Testing 4/4 and Brave 4/4 passed on the exact final MV3 output. Branded stable Chrome 151 ignored command-line unpacked-extension loading and timed out; this is a harness/distribution limitation, not a passing Chrome-stable claim. These tests invoke no wallet or tx.                                |
| Local extension package             | Two consecutive `pnpm package:extension:local` runs                                 | Both policy gates produced the same seven-entry ZIP with deterministic 1980 timestamps: `apps/extension/.output/deskextension-0.1.0-chrome.zip`, 315,812 bytes, 1,110,940 bytes uncompressed, SHA-256 `fe4b372a2ec85a047ed47f9b06e97e49c8491b5cae23ef9873617d007615d3c8`.                                            |
| Secret scan                         | Gitleaks 8.24.3 over the exact non-ignored working-tree file set                    | Passed with no findings across approximately 2.13 MB. The scan used the repository's narrow `.gitleaks.toml` test-fixture allowlist and excluded ignored dependencies, build outputs, and local evidence.                                                                                                            |
| Production dependency audit         | `pnpm audit --prod --audit-level high`                                              | Passed the configured high-severity gate after one registry retry: 0 critical, 0 high, 1 moderate. The remaining advisory is `uuid@8.3.2` through the latest `@solana/web3.js@1.98.4` → `jayson@4.3.0`; the installed Jayson call sites use `uuid.v4`, while CVE-2026-41907 affects the v3/v5/v6 caller-buffer APIs. |
| Rust static and unit gates          | Locked Rust formatting, Clippy with warnings denied, workspace tests, and IDL check | Formatting, Clippy, and IDL check passed; 20/20 Rust tests passed. No Rust/program source changed after those recorded gates.                                                                                                                                                                                        |
| Reproducible Anchor build           | Two clean builds using official `solanafoundation/anchor:v0.32.1`                   | Both builds passed and produced byte-identical program, IDL, and generated TypeScript outputs.                                                                                                                                                                                                                       |

The 383 normal-run JavaScript tests break down as follows:

| Package                  |  Passed | Skipped in normal run |
| ------------------------ | ------: | --------------------: |
| `@desk/domain`           |      44 |                     0 |
| `@desk/solana-client`    |      54 |                     0 |
| `@desk/extension`        |     186 |                     0 |
| `@desk/api`              |      32 |                     1 |
| `@desk/indexer`          |      26 |                     0 |
| `@desk/db`               |      12 |                     5 |
| `@desk/api-client`       |       8 |                     0 |
| `@desk/config`           |       3 |                     0 |
| `@desk/localnet-p0`      |       6 |                     0 |
| `@desk/testkit`          |       0 |                     0 |
| `@desk/ui`               |       0 |                     0 |
| `@desk/wallet-transport` |      12 |                     0 |
| **Total**                | **383** |                 **6** |

## Checkpoint artifact digests

These are hashes of the verified checkpoint outputs, not signed release
artifacts and not proof that the scaffold program ID was deployed.

| Artifact                    |          Size | SHA-256                                                            |
| --------------------------- | ------------: | ------------------------------------------------------------------ |
| Anchor program `.so`        | 514,192 bytes | `11c3be69cf63d16826ea5fa95f006150276ae09ffe787a3d1be348a78c872c4d` |
| Anchor IDL                  |  22,944 bytes | `35354efa0b8c040931dc9cf262bd78d28815c8ee54f8d40c43b0441da712755c` |
| Generated TypeScript client |  23,120 bytes | `5279db70f99291008b1e3c1167f86388f0d5ad31e03064b6955c9b1d46e0840d` |
| Chrome MV3 extension ZIP    | 315,812 bytes | `fe4b372a2ec85a047ed47f9b06e97e49c8491b5cae23ef9873617d007615d3c8` |

## CI context

[GitHub Actions run 32928506930](https://github.com/ozzyxbt/desk-swap/actions/runs/32928506930)
passed JavaScript/PostgreSQL/package/audit, unpacked Chrome E2E, Anchor/Rust audit,
and secret-scan jobs for an earlier pre-P0 tree. The first run for the pushed P0
checkpoint, [run 32993293053](https://github.com/ozzyxbt/desk-swap/actions/runs/32993293053),
passed its Anchor/Rust job but exposed clean-run WXT postinstall ordering in both
JavaScript jobs and three narrow secret-scan false positives. Pull request
[run 33053674502](https://github.com/ozzyxbt/desk-swap/actions/runs/33053674502)
then passed JavaScript/PostgreSQL/package/audit, unpacked Chrome E2E,
Anchor/Rust/audit/IDL, and full-history secret-scan jobs for code/config commit
`fb8383d`. This evidence-only follow-up changes no source, manifest, lockfile,
build script, or workflow; its replacement PR run must remain green before
merge. A green `main` run after merge remains a release gate.

## Native local-validator P0 candidate

This is a separate, sanitized candidate record from one exact disposable Agave
2.3.0 validator run. It is not deployment proof, devnet evidence, a release
gate, or a production configuration decision. The harness used the program
artifact whose SHA-256 is recorded above and omitted disposable addresses,
signatures, keypairs, genesis hash, and transaction logs from the tracked file.

| Give NFTs | Wire bytes | Accounts | Native simulation CU | Finalized execution | Boundary/result                                                |
| --------: | ---------: | -------: | -------------------- | ------------------: | -------------------------------------------------------------- |
|         1 |       1028 |       28 | 139,872 × 3          |          139,872 CU | Success                                                        |
|         2 |       1143 |       33 | 188,640 × 3          |          188,640 CU | Success                                                        |
|         3 |       1258 |       38 | Not run              |             Not run | 1232-byte transport rejection before simulation/program/config |
|         4 |       1373 |       43 | Not run              |             Not run | 1232-byte transport rejection before simulation/program/config |

Each successful N used an isolated disposable taker and had every destination
ATA absent before submission. The run finalized nine exact, frozen per-offer ALT
lifecycles without a shared union table. Finalized real-transaction checks also
passed for replay, unauthorized taker, expiry, revoked delegation,
cancellation/idempotent cancellation, late-leg atomic rollback, and competing
fills with exactly one settlement and receipt. A graceful validator restart
preserved the checked config, receipts, and token balances.

The tracked evidence is
[`packages/localnet-p0/evidence/localnet-p0-summary.json`](../packages/localnet-p0/evidence/localnet-p0-summary.json),
with scope and reproduction instructions in
[`packages/localnet-p0/README.md`](../packages/localnet-p0/README.md). It supports
`max_give_nfts = 2` only as the current native-local P0 candidate.

## Known non-evidence and missing scope

- `7b65PDRrqdsUuuAfcyBytzRUEVWae8kegi5Fyp1qJx6j` remains a scaffold program
  ID. The disposable harness loaded the checkpoint artifact into its owned
  local validator, but no persistent localnet, devnet, or mainnet deployment is
  established by these builds.
- Economic create, accept, and cancel wallet actions remain disabled in the
  extension. The page integration installs a route watcher only; it exposes no
  persistent or one-shot marketplace-world wallet command path. The repository
  now has a default-off exact-origin/capability protocol and UI adapters for ALT
  continuation, offer publication, and lifecycle records, but no trusted signer
  deployment, external listener, provider call, or enabled flag. ADR A12 remains
  an activation blocker.
- The browser suites are read-only. There is no local-validator wallet or
  economic browser E2E, signed extension transaction, or indexer-convergence
  proof. The native harness evidence above does not substitute for that browser
  path.
- ALT planning, exact workflow persistence/reconciliation, API table binding,
  and nine native finalized table lifecycles now have candidate evidence. Wallet
  submission of the complete lifecycle through the extension remains unverified
  and disabled.
- WebSocket ingestion, live asset ingestion, and provider failover remain
  incomplete.
- There is no devnet deployment, `verify:devnet` result, explorer transaction,
  or deployment-backed release artifact.
- The exact local frozen install completed from the current-platform
  content-addressed store with lockfile integrity enforced. The current-tree
  production audit passed the configured high-severity threshold, but the
  moderate transitive UUID advisory recorded above remains an explicit
  checkpoint risk until the upstream Solana/Jayson dependency line supplies a
  compatible patched version or a separately tested override is adopted. A new
  green CI run remains a release gate.
- The Git repository root is `desk-swap`, its private origin is
  `ozzyxbt/desk-swap`, and `.github/workflows/ci.yml` is discoverable from that
  root. Workflow placement is not release evidence.
- No marketplace partnership, custody, fulfillment, fair-value guarantee,
  cross-chain support, or mainnet readiness has been established.

No secrets, private key material, transaction signatures, or raw wallet payloads
belong in this file.
