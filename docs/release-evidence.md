# Release evidence

Latest snapshot date: 2026-09-05 (Europe/Istanbul).

This file records dated local verification checkpoints. Each result and digest
applies only to its named checkpoint; none is deployment evidence or makes the
project release-ready.

## Review-correctness checkpoint — 2026-09-05

Scope: prevent stale marketplace RPC results and post-navigation candidate
messages from restoring context; paginate offers, inbox, owned assets, and
composer candidates; coordinate offer insertion with indexed evidence; preserve
packaged API/RPC paths and require Chrome 116+. The workflow UI now consumes the
shared trusted-transport availability flag. Both activation flags remain false.

- `pnpm check` passed formatting, lint, typecheck, tests, and builds across all
  14 packages. The normal Vitest run passed 745 tests in 84 files; 22 conditional
  cases were skipped (21 PostgreSQL and one live-validator API case). The root
  foundation/endpoint suite passed 11/11. This includes 12 background-context,
  six pagination, and 13 in-memory event-order regression cases.
- The separately enabled database suite passed 46/46, including all 21 real
  PostgreSQL cases and three deliberately interleaved insert/event races. Fresh
  migrations through `0004_offer_event_lookup` passed. A populated `0003 → 0004`
  upgrade retained 10,000 historical events, and `EXPLAIN` selected the new
  offer-hash expression index. The owned disposable database and volume were
  removed after verification; no existing database was changed.
- Exact-current source passed five read-only browser tests in Chrome for
  Testing and five in Brave, including a delayed real RPC response after
  conflicting page hydration. The signer hygiene suite passed 2/2 separately.
  These tests do not invoke a wallet or execute an economic transaction.
- Packaging with `/desk` and `/project-id` endpoint paths passed; inspection
  confirmed both paths in compiled code while manifest permissions/CSP retained
  origins only. A final default localnet package passed policy checks with
  Chrome minimum 116 and the unchanged default permission set.
- The final seven-entry ZIP is 337,654 bytes, 1,215,134 bytes uncompressed, with
  deterministic 1980 timestamps and SHA-256
  `dcaf481d18dcb3c65a0375889ff9b1add96b0478f2132a7a17560eaa141506f5`.
  The ignored output is `apps/extension/.output/deskextension-0.1.0-chrome.zip`.

Migration `0004` adds an index only: the application fix replays evidence for
new inserts; it does not backfill any previously misprojected existing offers.
Such data would require a separate evidence-backed repair. No Rust source,
dependency, or lockfile changed in this slice. Native-validator/reproducible
Anchor builds and dependency/secret audits were not rerun locally for this
checkpoint; exact-head CI remains required. All wallet/deployment blockers in
the MVP TODO remain open.

## Historical verified checkpoint — 2026-09-04

| Gate                                | Command or scope                                                                    | Recorded result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frozen JavaScript install           | Pinned pnpm 9.0.5 frozen install                                                    | Passed for the root plus all 14 child projects with the final lockfile current.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Formatting                          | Full Prettier check                                                                 | Passed. Rust formatting belongs to the unchanged program checkpoint recorded below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Workspace lint                      | All 14 child-project lint gates plus root scripts/config                            | Passed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Workspace type safety               | All 14 child-project typecheck gates                                                | Passed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Workspace build                     | All 14 child-project build gates                                                    | Passed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| JavaScript tests                    | All workspace Vitest suites, then foundation smoke tests                            | 714 passed in 83 files and 6 conditional tests skipped in 2 files, followed by 7/7 foundation tests. The skips were 1 live Solana-validator API gate and 5 PostgreSQL-gated database tests.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| PostgreSQL migration and repository | Real PostgreSQL 17 migration; gated `@desk/db` suite on fresh and upgrade paths     | The immediately preceding checkpoint passed fresh and populated-upgrade migrations plus 17/17 real-database tests. No database source, schema, migration, or database dependency changed in this combined continuation, so the real-database command was not rerun.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Deployment verifier                 | Unit/adversarial tests plus disposable native Agave 2.3.0 integration               | 41/41 verifier tests and 8/8 localnet-harness tests passed. After validator restart, the live verifier passed all 48 required deployment observations. This is disposable-local candidate evidence, not persistent deployment or release proof.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Browser integration                 | Playwright persistent-context suites                                                | The exact-current unpacked MV3 output passed the read-only Chrome for Testing 151 4/4 and Brave 152 4/4 suites. The signer suite separately passed 2/2 in real Chromium with BFCache available; in addition to fragment hygiene and replay rejection, it proves lifecycle loss while the dynamically imported application chunk is stalled yields zero RESUME messages. These suites invoke no wallet or transaction, and browser restart/session restore remains a gate. Branded stable Chrome 152 again ignored command-line unpacked-extension loading and timed out before the extension service worker appeared; this remains a harness/distribution limitation, not a passing Chrome-stable claim. |
| Local extension package             | Final `pnpm package:extension:local` policy run                                     | Passed and produced a seven-entry ZIP with deterministic 1980 timestamps: `apps/extension/.output/deskextension-0.1.0-chrome.zip`, 336,591 bytes, 1,211,352 bytes uncompressed, SHA-256 `cb6195bd275095b268b64b1854ae49771605a6579508c71d5eaf1ea64277b172`. The retained default manifest omits `externally_connectable` and `webNavigation`; its permissions remain `sidePanel`, `storage`, `activeTab`, and `scripting`.                                                                                                                                                                                                                                                                               |
| Secret scan                         | Gitleaks over the non-ignored working tree and full Git history                     | The preceding checkpoint passed locally with no findings. Gitleaks is unavailable on this host for the exact continuation tree, so a green exact-head CI scan remains required. Ignored local validator keys, raw evidence, dependencies, and build outputs are not release artifacts.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Production dependency audit         | `pnpm audit --prod --audit-level high`                                              | The exact local tree passed the high-severity threshold with 0 critical/high and 3 moderate findings on the documented transitive `uuid@8.3.2` advisory paths. This slice changes no dependency or lockfile; CI must repeat the audit for the exact pull-request head.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Rust static and unit gates          | Locked Rust formatting, Clippy with warnings denied, workspace tests, and IDL check | Formatting, Clippy, and IDL check passed; 20/20 Rust tests passed. No Rust/program source changed after those recorded gates.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Reproducible Anchor build           | Two clean builds using official `solanafoundation/anchor:v0.32.1`                   | Both builds passed and produced byte-identical program, IDL, and generated TypeScript outputs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

The 714 normal-run JavaScript tests break down as follows:

| Package                     |  Passed | Skipped in normal run |
| --------------------------- | ------: | --------------------: |
| `@desk/domain`              |      44 |                     0 |
| `@desk/solana-client`       |      54 |                     0 |
| `@desk/extension`           |     414 |                     0 |
| `@desk/signer`              |      28 |                     0 |
| `@desk/api`                 |      32 |                     1 |
| `@desk/indexer`             |      26 |                     0 |
| `@desk/db`                  |      12 |                     5 |
| `@desk/api-client`          |       8 |                     0 |
| `@desk/config`              |       3 |                     0 |
| `@desk/deployment-verifier` |      41 |                     0 |
| `@desk/localnet-p0`         |       8 |                     0 |
| `@desk/testkit`             |       0 |                     0 |
| `@desk/ui`                  |       0 |                     0 |
| `@desk/wallet-transport`    |      44 |                     0 |
| **Total**                   | **714** |                 **6** |

## Checkpoint artifact digests

These are hashes of the verified checkpoint outputs, not signed release
artifacts and not proof that the scaffold program ID was deployed.

| Artifact                    |          Size | SHA-256                                                            |
| --------------------------- | ------------: | ------------------------------------------------------------------ |
| Anchor program `.so`        | 514,192 bytes | `11c3be69cf63d16826ea5fa95f006150276ae09ffe787a3d1be348a78c872c4d` |
| Anchor IDL                  |  22,944 bytes | `35354efa0b8c040931dc9cf262bd78d28815c8ee54f8d40c43b0441da712755c` |
| Generated TypeScript client |  23,120 bytes | `5279db70f99291008b1e3c1167f86388f0d5ad31e03064b6955c9b1d46e0840d` |
| Chrome MV3 extension ZIP    | 336,591 bytes | `cb6195bd275095b268b64b1854ae49771605a6579508c71d5eaf1ea64277b172` |

## CI context

[PR #8 run 33736422048](https://github.com/ozzyxbt/desk-swap/actions/runs/33736422048)
passed all four jobs for request-bound wallet-session use-claim head `3a3c536`.
Its merge to `main` as `3e7866b` was followed by
[main run 33738618147](https://github.com/ozzyxbt/desk-swap/actions/runs/33738618147),
which also passed all four jobs. Those runs cover the dormant proof/session core
and irreversible one-shot use claim before the current workflow-binding slice.
A green workflow for the exact current pull-request head and a green `main`
workflow after merge remain release gates.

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
  and lifecycle records. Blank builds register no external listener; a
  configured build installs the dormant session-backed router/controller plus
  the proof-session store/coordinator. Strict timestamp receipts keep runtime
  capability persistence, both outer launch-state writes, final live
  authorization, and the immediate pre-navigation sample monotonic and before
  inclusive expiry. The proof core has local unit evidence
  for canonical address/context challenge bytes, 60-second challenge and
  15-minute session caps, Ed25519 proof re-verification, persist-before-success
  activation, replay/revoke/supersede races, worker recreation, hostile records
  and trusted-context-only session storage. It burns one active proof into an
  irreversible revision-2 claim bound to one exact economic request, account,
  marketplace/signer document set and request/session expiry. It persists only
  hashes of raw capability/claim secrets and has adversarial evidence for
  replay, revoke/supersede, cross-config namespace isolation, clock rollback,
  exact expiry, ambiguous writes and worker recreation.
  Version-4 transaction and reviewed-message prompt claims now persist only the
  minimum nonsecret session reference and its prelaunch clock floor. They
  reconstruct the exact snapshot from digest-bound outer
  account/page/document fields after worker suspension. Live request expiry is
  capped by session expiry while terminal pull recovery retains the reviewed
  workflow deadline because it cannot prompt. At provider time, the runtime
  projects the validated capability snapshot's claim ID and the helper performs
  outer CAS, irreversible session burn, and outer CAS. Browser/session-expiry
  proofs bracket a single-use capability commit while the outer workflow lock
  remains held; concurrent completion/cancellation is rejected until that
  authorization settles, the second proof timestamp advances the ACK clock
  floor, and the coordinator samples time again before creating its ACK. A new
  reviewed-message workflow's first write already contains its prompt claim
  instead of a crash-strandable empty record. Public projections omit the
  reference, old workflow versions are purged, and terminal pull recovery
  requires no live session. This remains non-authorizing without all later
  checks and the exact transport CAS; there is still no runtime confirmation/
  creation path or live provider provenance.
  An undeployed, inert two-document signer scaffold keeps A import/provider-free
  while it durably redeems the capability before a full replace; B synchronously
  scrubs before its imported client consumes the derived SHA-256 resume bearer
  exactly once. Real Chromium confirms that immutable sender and
  Navigation Timing snapshots can retain launch URLs, so neither value is
  treated as erased by `replaceState`. There is still no deployed signer
  app/domain, live provider-established wallet session/confirmation UI, wallet
  adapter, provider call, or enabled flag. The serialized provider-time
  `PROMPT_STARTED` hook revalidates the exact outer workflow, live finalized
  state, irreversible wallet-session use, inactive marketplace document,
  active-visible clean resume document, and inclusive request/session TTL. ADR
  A12 therefore remains an activation blocker. The signer-side dormant gate now
  preserves the `v1` paths/wire version, accepts `CLAIMED` revision 2, sends one
  `PROMPT_STARTED` with `expectedRevision: 2`, and requires the exact correlated
  revision-3 ACK receipt with
  `promptStartedAtMs <= authorizedAtMs < providerExpiresAtMs`. It captures a
  pre-import exact-document guard and a clean
  same-document/top-level/no-opener/visible/focused witness before RESUME,
  invalidates them on lifecycle loss including chunk loading, enforces monotonic
  send/ACK/pre-provider deadlines, and burns an opaque `WeakMap`-backed RAM
  permit before synchronous callback entry. The main/UI does not request that
  permit. The generic helper
  proves callback entry only, not the actual provider invocation; activation
  requires a pinned concrete adapter with no await/then/import/discovery/storage/
  network/user-callback gap after the final check, an AST policy test, and
  real-wallet E2E. Legacy direct transaction and message-signing callbacks are
  removed, and the wallet-transport policy exports no callable provider API.
  `TRUSTED_WALLET_TRANSPORT_AVAILABLE` and `ECONOMIC_ACTIONS_ENABLED` remain
  literal `false`.
- The signer Chromium suite is fragment/lifecycle hygiene evidence only. It uses
  a test-only receiver, invokes no provider, and does not cover visited-history
  database deletion, browser restart/crash/session restore, real Chrome/Brave
  wallets, or an economic transaction. There is no local-validator wallet or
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
- The exact local frozen install completed with lockfile integrity enforced. The
  signer adds only a workspace production dependency on
  `@desk/wallet-transport` and reuses already-pinned test/build tooling, but the
  exact-tree production-audit request timed out. The preceding moderate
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
