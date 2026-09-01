# Release evidence

Snapshot date: 2026-09-01 (Europe/Istanbul).

This file records the final local verification checkpoint for the current tree.
The results and digests below are reproducibility evidence for that exact tree;
they are not deployment evidence and do not make the project release-ready.

## Verified checkpoint

| Gate                                | Command or scope                                                                        | Recorded result                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frozen JavaScript install           | Pinned pnpm 9.0.5, frozen install with scripts deferred, then pending lifecycle rebuild | Passed for the root plus all 13 child projects. The final lockfile was current, 441 current-platform packages were linked, native lifecycle scripts completed, and WXT prepare succeeded.                                                                                                                                                                                                                         |
| Formatting                          | Full Prettier check                                                                     | Passed. Rust formatting belongs to the unchanged program checkpoint recorded below.                                                                                                                                                                                                                                                                                                                               |
| Workspace lint                      | All 13 child-project lint gates plus root scripts/config                                | Passed after the frozen relink.                                                                                                                                                                                                                                                                                                                                                                                   |
| Workspace type safety               | All 13 child-project typecheck gates                                                    | Passed after the frozen relink.                                                                                                                                                                                                                                                                                                                                                                                   |
| Workspace build                     | All 13 child-project build gates                                                        | Passed after the frozen relink.                                                                                                                                                                                                                                                                                                                                                                                   |
| JavaScript tests                    | All workspace Vitest suites, then foundation smoke tests                                | 521 passed and 6 conditional tests skipped, followed by 7/7 foundation tests. The skips were 1 live Solana-validator API gate and 5 PostgreSQL-gated database tests.                                                                                                                                                                                                                                              |
| PostgreSQL migration and repository | Real PostgreSQL 17 migration; gated `@desk/db` suite on fresh and upgrade paths         | The immediately preceding checkpoint passed fresh and populated-upgrade migrations plus 17/17 real-database tests. No database source, schema, migration, or database dependency changed in this combined continuation, so the real-database command was not rerun.                                                                                                                                               |
| Deployment verifier                 | Unit/adversarial tests plus disposable native Agave 2.3.0 integration                   | 41/41 verifier tests and 8/8 localnet-harness tests passed. After validator restart, the live verifier passed all 48 required deployment observations. This is disposable-local candidate evidence, not persistent deployment or release proof.                                                                                                                                                                   |
| Browser integration                 | Playwright persistent-context read-only suite                                           | Chrome for Testing 4/4 and Brave 4/4 passed on the exact final MV3 output. Branded stable Chrome 151 ignored command-line unpacked-extension loading and timed out; this is a harness/distribution limitation, not a passing Chrome-stable claim. These tests invoke no wallet or tx.                                                                                                                             |
| Local extension package             | Final `pnpm package:extension:local` policy run                                         | Passed and produced a seven-entry ZIP with deterministic 1980 timestamps: `apps/extension/.output/deskextension-0.1.0-chrome.zip`, 331,919 bytes, 1,187,546 bytes uncompressed, SHA-256 `334abaca684b601057d656ea4ac06c669746788f4b7e95a68c627c884ce464f1`. A separate configured-origin policy run required exactly one external match plus `webNavigation`; the retained ZIP is the default build with neither. |
| Secret scan                         | Gitleaks 8.24.3 over the non-ignored working-tree file set                              | The predecessor PR runs passed with no findings; a fresh full-history scan for this integrated PR head remains required before merge. Ignored local validator keys, raw evidence, dependencies, and build outputs are not release artifacts.                                                                                                                                                                      |
| Production dependency audit         | `pnpm audit --prod --audit-level high`                                                  | The exact-tree local rerun timed out at the registry. The deployment package reuses already-pinned `@solana/web3.js` 1.98.4 and Zod 3.25.76; the preceding checkpoint had 0 critical, 0 high, and the documented moderate `uuid@8.3.2` advisory. A successful CI audit remains required.                                                                                                                          |
| Rust static and unit gates          | Locked Rust formatting, Clippy with warnings denied, workspace tests, and IDL check     | Formatting, Clippy, and IDL check passed; 20/20 Rust tests passed. No Rust/program source changed after those recorded gates.                                                                                                                                                                                                                                                                                     |
| Reproducible Anchor build           | Two clean builds using official `solanafoundation/anchor:v0.32.1`                       | Both builds passed and produced byte-identical program, IDL, and generated TypeScript outputs.                                                                                                                                                                                                                                                                                                                    |

The 521 normal-run JavaScript tests break down as follows:

| Package                     |  Passed | Skipped in normal run |
| --------------------------- | ------: | --------------------: |
| `@desk/domain`              |      44 |                     0 |
| `@desk/solana-client`       |      54 |                     0 |
| `@desk/extension`           |     270 |                     0 |
| `@desk/api`                 |      32 |                     1 |
| `@desk/indexer`             |      26 |                     0 |
| `@desk/db`                  |      12 |                     5 |
| `@desk/api-client`          |       8 |                     0 |
| `@desk/config`              |       3 |                     0 |
| `@desk/deployment-verifier` |      41 |                     0 |
| `@desk/localnet-p0`         |       8 |                     0 |
| `@desk/testkit`             |       0 |                     0 |
| `@desk/ui`                  |       0 |                     0 |
| `@desk/wallet-transport`    |      23 |                     0 |
| **Total**                   | **521** |                 **6** |

## Checkpoint artifact digests

These are hashes of the verified checkpoint outputs, not signed release
artifacts and not proof that the scaffold program ID was deployed.

| Artifact                    |          Size | SHA-256                                                            |
| --------------------------- | ------------: | ------------------------------------------------------------------ |
| Anchor program `.so`        | 514,192 bytes | `11c3be69cf63d16826ea5fa95f006150276ae09ffe787a3d1be348a78c872c4d` |
| Anchor IDL                  |  22,944 bytes | `35354efa0b8c040931dc9cf262bd78d28815c8ee54f8d40c43b0441da712755c` |
| Generated TypeScript client |  23,120 bytes | `5279db70f99291008b1e3c1167f86388f0d5ad31e03064b6955c9b1d46e0840d` |
| Chrome MV3 extension ZIP    | 331,919 bytes | `334abaca684b601057d656ea4ac06c669746788f4b7e95a68c627c884ce464f1` |

## CI context

[PR #4 run 33320680137](https://github.com/ozzyxbt/desk-swap/actions/runs/33320680137)
passed JavaScript quality, unpacked Chrome E2E, Anchor/Rust/audit/IDL, and
full-history secret scan for reviewed-workflow handoff commit
`f61d2d624d5fc454d91e6d01ac05be590354401a`.
[PR #3 combined run 33534856130](https://github.com/ozzyxbt/desk-swap/actions/runs/33534856130)
passed the same four jobs for the conflict-resolved deployment-verifier head
`6026b62151061dfec535868137f7319b74486c83`, which was merged to `main` as
`4f951b1dfc61867b7268deaddf4596f263b2e48f`. Neither predecessor run covers the
provider-time authorization continuation; its pull-request workflow and a green
`main` workflow after merge remain release gates.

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
  now has a default-off exact-origin/capability protocol, internally issued
  session-only handoffs for reviewed transaction/message workflows, pull-only
  terminal recovery, and UI adapters for ALT continuation, offer publication,
  and lifecycle records. Blank builds register no external listener. A
  configured build can install the dormant session-backed router and controller,
  but there is no deployed signer app/domain, authenticated wallet session,
  wallet adapter, provider call, or enabled flag. A serialized provider-time
  `PROMPT_STARTED` hook now revalidates the exact outer workflow, live finalized
  state, inactive marketplace document, active-visible signer document, and
  inclusive TTL, but its authenticated wallet-session gate deliberately rejects.
  ADR A12 therefore remains an activation blocker.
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
  content-addressed store with lockfile integrity enforced. The deployment
  verifier adds only workspace importers over already-pinned external packages,
  but the exact-tree production-audit request timed out; the preceding moderate
  transitive UUID advisory remains an explicit checkpoint risk until the
  upstream Solana/Jayson dependency line supplies a compatible patched version
  or a separately tested override is adopted. A new green CI audit remains a
  release gate.
- The Git repository root is `desk-swap`, its private origin is
  `ozzyxbt/desk-swap`, and `.github/workflows/ci.yml` is discoverable from that
  root. Workflow placement is not release evidence.
- No marketplace partnership, custody, fulfillment, fair-value guarantee,
  cross-chain support, or mainnet readiness has been established.

No secrets, private key material, transaction signatures, or raw wallet payloads
belong in this file.
