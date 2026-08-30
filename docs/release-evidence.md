# Release evidence

Snapshot date: 2026-08-30 (Asia/Seoul).

This file records the final local verification checkpoint for the current tree.
The results and digests below are reproducibility evidence for that exact tree;
they are not deployment evidence and do not make the project release-ready.

## Verified checkpoint

| Gate                                | Command or scope                                                                    | Recorded result                                                                                                                                                                                                                                                                                                      |
| ----------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frozen JavaScript install           | Pinned pnpm 9.0.5, `install --frozen-lockfile`                                      | Passed for the root plus all 13 child projects. The lockfile was current, 441 current-platform packages were linked, deferred third-party scripts rebuilt, and WXT prepare completed.                                                                                                                                |
| Formatting                          | Full Prettier check; locked Rust formatting                                         | Full current-tree Prettier passed. Rust formatting is inherited from the unchanged-program checkpoint below.                                                                                                                                                                                                         |
| Workspace lint                      | All 13 child-project lint gates plus root scripts/config                            | Passed.                                                                                                                                                                                                                                                                                                              |
| Workspace type safety               | All 13 child-project typecheck gates                                                | Passed.                                                                                                                                                                                                                                                                                                              |
| Workspace build                     | All 13 child-project build gates                                                    | Passed.                                                                                                                                                                                                                                                                                                              |
| JavaScript tests                    | All workspace Vitest suites, then foundation smoke tests                            | 426 passed and 6 conditional tests skipped, followed by 7/7 foundation tests. The skips were 1 live Solana-validator API gate and 5 PostgreSQL-gated database tests.                                                                                                                                                 |
| PostgreSQL migration and repository | Real PostgreSQL 17 migration; gated `@desk/db` suite on fresh and upgrade paths     | The immediately preceding checkpoint passed fresh and populated-upgrade migrations plus 17/17 real-database tests. No database source, schema, migration, or database dependency changed in this verifier-only continuation, so the real-database command was not rerun.                                             |
| Deployment verifier                 | Unit/adversarial tests plus disposable native Agave 2.3.0 integration               | 41/41 verifier tests and 8/8 localnet-harness tests passed. After validator restart, the live verifier passed all 48 required deployment observations. This is disposable-local candidate evidence, not persistent deployment or release proof.                                                                      |
| Browser integration                 | Playwright persistent-context read-only suite                                       | Chrome for Testing 4/4 passed on the current final MV3 output. The prior Brave 4/4 evidence targets the same byte-identical packaged output. Branded stable Chrome 151 ignored command-line unpacked-extension loading; that is not a passing Chrome-stable claim. These tests invoke no wallet or transaction.      |
| Local extension package             | Two consecutive `pnpm package:extension:local` runs                                 | Both current policy gates produced the same seven-entry ZIP with deterministic 1980 timestamps: `apps/extension/.output/deskextension-0.1.0-chrome.zip`, 315,812 bytes, 1,110,940 bytes uncompressed, SHA-256 `fe4b372a2ec85a047ed47f9b06e97e49c8491b5cae23ef9873617d007615d3c8`.                                    |
| Secret scan                         | Gitleaks 8.24.3                                                                     | The base checkpoint passed. Gitleaks was unavailable locally for this verifier diff; the new pull request's full-history secret-scan job must pass before merge. Ignored local validator keys, raw evidence, dependencies, and build outputs are not release artifacts.                                              |
| Production dependency audit         | `pnpm audit --prod --audit-level high`                                              | The current registry request timed out after all retries, so no new local audit result is claimed. The lock adds only workspace importers over already-pinned `@solana/web3.js` 1.98.4 and Zod 3.25.76; the prior result was 0 critical, 0 high, and 1 moderate transitive UUID advisory. The PR CI audit must pass. |
| Rust static and unit gates          | Locked Rust formatting, Clippy with warnings denied, workspace tests, and IDL check | The base checkpoint passed formatting, Clippy, IDL check, and 20/20 Rust tests. No Rust, program, Cargo manifest, or Cargo lockfile changed in this continuation.                                                                                                                                                    |
| Reproducible Anchor build           | Two clean builds using official `solanafoundation/anchor:v0.32.1`                   | Both base-checkpoint builds passed and produced byte-identical program, IDL, and generated TypeScript outputs; their unchanged hashes are reproduced below.                                                                                                                                                          |

The 426 normal-run JavaScript tests break down as follows:

| Package                     |  Passed | Skipped in normal run |
| --------------------------- | ------: | --------------------: |
| `@desk/domain`              |      44 |                     0 |
| `@desk/solana-client`       |      54 |                     0 |
| `@desk/extension`           |     186 |                     0 |
| `@desk/api`                 |      32 |                     1 |
| `@desk/indexer`             |      26 |                     0 |
| `@desk/db`                  |      12 |                     5 |
| `@desk/api-client`          |       8 |                     0 |
| `@desk/config`              |       3 |                     0 |
| `@desk/deployment-verifier` |      41 |                     0 |
| `@desk/localnet-p0`         |       8 |                     0 |
| `@desk/testkit`             |       0 |                     0 |
| `@desk/ui`                  |       0 |                     0 |
| `@desk/wallet-transport`    |      12 |                     0 |
| **Total**                   | **426** |                 **6** |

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

[GitHub Actions run 33105952179](https://github.com/ozzyxbt/desk-swap/actions/runs/33105952179)
passed JavaScript quality, secret scan, unpacked Chrome E2E, and the full
Anchor/Rust/audit/deterministic-IDL job for base commit `02019cd`. The deployment
verifier, localnet integration, root scripts, lock importers, and documentation
in this checkpoint are newer and are not covered by that run. Their pull-request
run must pass every required job before merge; a green `main` run after merge
remains a release gate.

## Native local-validator P0 candidate

This is a separate, sanitized candidate record from one exact disposable Agave
2.3.0 validator run. It is not deployment proof, devnet evidence, a release
gate, or a production configuration decision. The harness used the program
artifact whose SHA-256 is recorded above and omitted disposable addresses,
signatures, keypairs, genesis hash, and transaction logs from the tracked file.

| Give NFTs | Wire bytes | Accounts | Native simulation CU | Finalized execution | Boundary/result                                                |
| --------: | ---------: | -------: | -------------------- | ------------------: | -------------------------------------------------------------- |
|         1 |       1028 |       28 | 138,372 × 3          |          138,372 CU | Success                                                        |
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

After that restart, the read-only deployment verifier passed 48/48 checks over
a byte-stable finalized observation window. It bound the exact genesis,
upgradeable Program/ProgramData and authority, unchanged `.so` and raw IDL,
ProtocolConfig, classic Test USDC mint, and exhaustive allowlist set. This is a
real disposable-local integration check, but still not evidence of a persistent
deployment, deployment transaction, source reproducibility, Circle provenance,
or release readiness.

The tracked evidence is
[`packages/localnet-p0/evidence/localnet-p0-summary.json`](../packages/localnet-p0/evidence/localnet-p0-summary.json),
with scope and reproduction instructions in
[`packages/localnet-p0/README.md`](../packages/localnet-p0/README.md). It supports
`max_give_nfts = 2` only as the current native-local P0 candidate.
The ignored full report SHA-256 is
`f003f2eda6f4b708508feb3c92d77bb6aef56f15bca3f57b8474be3397c02b3a`;
the tracked sanitized summary SHA-256 is
`9078242436e38b2675535a4f67d14906cd503f4727dedd6a4cd88a1185d6d3b0`.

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
  content-addressed store with lockfile integrity enforced. The current local
  production-audit request timed out; the prior lock audit's moderate transitive
  UUID advisory remains an explicit checkpoint risk until the upstream
  Solana/Jayson dependency line supplies a compatible patched version or a
  separately tested override is adopted. The PR's network-backed audit and all
  other CI jobs must pass before merge.
- The Git repository root is `desk-swap`, its private origin is
  `ozzyxbt/desk-swap`, and `.github/workflows/ci.yml` is discoverable from that
  root. Workflow placement is not release evidence.
- No marketplace partnership, custody, fulfillment, fair-value guarantee,
  cross-chain support, or mainnet readiness has been established.

No secrets, private key material, transaction signatures, or raw wallet payloads
belong in this file.
