# Operations and incident runbook

Status: **Provisional; not deployment evidence**

Last reviewed: 2026-08-30

## Source and use notice

The build brief names `/opt/data/forge/EXTENSION_MVP_SPEC.md` as the authoritative product source. That file is missing. The brief, this runbook, and its command names are therefore provisional and must be reconciled with the authoritative specification and actual workspace scripts.

This runbook contains no live program ID, genesis hash, USDC mint, RPC
provider, authority address, host selector, transaction signature, contact, or
deployment output. The only measured values cited here are explicitly linked to
the sanitized disposable native-local candidate; they are not devnet,
production, deployment, or release evidence. Replace any other placeholder only
with an observed value and retain its evidence.

Mainnet operations are out of scope. These procedures apply only to localnet and devnet until a separate mainnet readiness decision is approved.

## Invariants operators protect

- V1 protocol fee is `0`; there is no fee-transfer path.
- Only the current owner of the exact get NFT, and the named taker when present, can accept.
- Every leg settles atomically in one transaction.
- Only currently allowlisted, explicitly capable assets settle.
- Chain receipts/config/clock/nonce and token state are authoritative; database state is a projection.
- The API and indexer hold no user or settlement signing key.
- Unresolved marketplace pages disable economic actions; availability never justifies guessing a mint.
- No environment, script, or operator uses mainnet under this MVP runbook.

If a proposed recovery would weaken one of these invariants, stop and escalate to protocol/security review.

## Roles and contacts

Populate the organization-specific register before a shared devnet demo or incident exercise:

| Role                        | Responsibility                                   | Named owner / channel |
| --------------------------- | ------------------------------------------------ | --------------------- |
| Incident commander          | Coordinates response and evidence log            | **Unassigned**        |
| Program operator            | Executes reviewed pause/config actions           | **Unassigned**        |
| Upgrade-authority custodian | Controls program upgrade approvals               | **Unassigned**        |
| API/database operator       | API, migrations, backup/restore                  | **Unassigned**        |
| Indexer/RPC operator        | Cursors, lag, provider failover, reconciliation  | **Unassigned**        |
| Extension release owner     | Package/build provenance and disable guidance    | **Unassigned**        |
| Security owner              | Severity, containment, disclosure, audit liaison | **Unassigned**        |
| Product/legal owner         | User copy, marketplace/physical-custody claims   | **Unassigned**        |

Do not store private contact details or keys in this public repository.

## Environment register

For each non-local environment, record verified values in an environment-specific evidence artifact, not as guessed examples here:

| Field                                    | Localnet                                             | Devnet                                                                                                                               |
| ---------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| RPC HTTP / WebSocket origin              | Local validator defaults from configured environment | **Unrecorded**                                                                                                                       |
| Genesis hash                             | Observe after validator start                        | **Unrecorded**                                                                                                                       |
| Program ID / deployment transaction slot | Observe after deploy                                 | **Unrecorded**                                                                                                                       |
| Program-data and upgrade authority       | Observe after deploy                                 | **Unrecorded**                                                                                                                       |
| Config PDA / pause / fee                 | Derive and read                                      | **Unrecorded**                                                                                                                       |
| USDC mint and label                      | Provisional default: clearly labeled test token      | **Provisional default: “Test USDC”; confirm whether the user/source spec instead selects independently verified Circle devnet USDC** |
| Allowlist entries / review evidence      | Seed fixture                                         | **Unrecorded**                                                                                                                       |
| API / extension origins                  | Local configuration                                  | **Unrecorded**                                                                                                                       |
| Commitment / finality policy             | Configuration                                        | **Unrecorded**                                                                                                                       |
| Release commit / package checksum        | Local artifact                                       | **Unrecorded**                                                                                                                       |

The brief's suggested `MAX_GIVE_NFTS=4` is not a benchmark. One exact disposable
native-local run found N=1 at 1028 bytes/28 accounts/138,372 CU and N=2 at 1143
bytes/33 accounts/188,640 CU, with three matching simulations and one finalized
execution for each. N=3 was 1258 bytes and failed the 1232-byte transport limit
before simulation or program/config evaluation. The repository therefore uses
`max_give_nfts = 2` only as the current local P0 candidate. A deployed limit
still requires measurements under that exact deployed build and configuration.
See the
[`localnet-p0` sanitized summary](../packages/localnet-p0/evidence/localnet-p0-summary.json).

## Prerequisites

- Pinned Node.js, pnpm/Corepack, Rust, Solana CLI, and Anchor versions from the repository's version document and lockfiles. The macOS arm64 helper installs checksum-verified Agave 2.3.0 below ignored `.local/`; other platforms supply the same binaries through `DESK_SOLANA_BIN_DIR`.
- PostgreSQL through Docker Compose or an approved local service.
- Chrome or Brave for unpacked extension testing.
- Dedicated local/devnet wallets. Never use a production wallet or mainnet authority.
- A clean checkout for release verification and sufficient disk space for validator/database/test artifacts.

Before running a command below, confirm it exists in the current package scripts and uses the intended cluster. Stop if environment validation fails.

## Secret handling

- Keep `.env`, keypairs, extension signing keys, database dumps, webhook secrets, and provider keys out of Git.
- Local seed keypairs live only under the ignored `.local/` path and are disposable.
- `SOLANA_ADMIN_KEYPAIR` is a server/operator path, never a `VITE_` or `WXT_PUBLIC_` value.
- Public extension variables may contain public RPC/API/program identifiers but no credentials.
- Never paste a seed phrase, private key, database URL with credentials, signed raw transaction, or authorization header into an issue, log, fixture, screenshot, or this runbook.
- If a secret appears in a client bundle or commit, treat it as compromised; removal from Git alone is not containment.

## First-time bootstrap

From the `desk-swap` repository root, the intended sequence from the brief is:

```bash
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env
pnpm db:up
pnpm db:migrate
anchor build
pnpm build
pnpm test
```

Expected operator behavior:

1. Inspect `.env.example` and set only localnet values initially.
2. Confirm `SOLANA_CLUSTER`, RPC URL, genesis hash, program ID, and USDC mint form one environment.
3. Confirm the extension build contains no server-only variable names or secrets.
4. Capture command, UTC timestamp, exit code, tool versions, source commit, and artifact path for each verification step.
5. A failed step blocks later milestones; do not copy expected output into evidence.

## Localnet procedure

The implemented deterministic P0 harness owns a disposable validator lifecycle,
loads the compiled settlement artifact, creates fresh fixtures, stops the
validator, restarts it, and stops it again after persistence checks. From the
repository root:

```bash
pnpm anchor:build
pnpm localnet:toolchain:install
pnpm test:p0:localnet
```

Do not start a second validator on the harness port. Override the default port
with `DESK_LOCALNET_RPC_PORT`, and use `DESK_LOCALNET_BENCHMARK_RUNS=3..10` to
increase the default three simulation samples. On non-macOS-arm64 hosts, set
`DESK_SOLANA_BIN_DIR` to an existing Agave/Solana 2.3.0 toolchain instead of
running the installer.

The run is acceptable only when the packet-safe range succeeds contiguously,
the immediate first-failure boundary is observed, successful transactions and
all negative submissions reach finalized status, every ALT is exact and frozen,
and post-restart state matches. Inspect the ignored full report at
`.local/localnet-p0/evidence/report.json`; publish only its sanitized form in
`packages/localnet-p0/evidence/localnet-p0-summary.json`. Never retain generated
keys, addresses, signatures, genesis hash, or raw transaction logs in tracked
evidence.

The tracked candidate currently records:

- N=1: 1028 bytes, 28 accounts, 138,372 CU in three simulations and finalized execution;
- N=2: 1143 bytes, 33 accounts, 188,640 CU in three simulations and finalized execution;
- N=3/N=4: 1258/1373 bytes, rejected by transport before simulation/program/config;
- nine exact, frozen, finalized per-offer ALTs without a shared union table;
- finalized replay, unauthorized-taker, expiry, revoked-delegate, cancel,
  atomic-rollback, and competing-fill negatives; and
- checked config, receipt, and token state preserved after graceful validator restart.

This remains a disposable native-local candidate, not a browser-wallet E2E,
devnet deployment, production limit, or release gate.

For separate manual full-stack development, run the validator in its own
terminal and treat reset as destructive to that local validator state:

```bash
solana-test-validator --reset
```

Then use the intended repository scripts only after confirming their
definitions. These brief-derived commands are not substitutes for the harness
above:

```bash
anchor deploy --provider.cluster localnet
pnpm seed:localnet
pnpm dev:api
pnpm dev:indexer
pnpm --filter @desk/extension dev
```

Any manual seed workflow must create clearly labeled test assets, Test USDC,
allowlist entries, maker state, and disposable keys only below `.local/`. Verify
the actual postconditions from RPC; script exit code alone is insufficient.

### Local readiness check

- [ ] RPC returns the expected local genesis hash and current slot.
- [ ] Program account is executable and corresponds to the locally built program/IDL.
- [ ] Config PDA reads `paused = false`, `fee_bps = 0`, the expected test USDC mint, allowed token programs, and measured basket limit.
- [ ] Seed assets have exact owner, supply, decimals, token program, metadata, allowlist, and capability state.
- [ ] Database migrations are at the expected revision; API `/health` and `/ready` differ correctly if dependencies fail.
- [ ] Indexer advances its cursor and reports bounded lag.
- [ ] Extension package has exact local fixture/API/RPC origins and no `<all_urls>` permission.
- [ ] Wallet-disconnected exact-mint offer read succeeds on both adapter fixtures.
- [ ] Program, API, extension, and two-wallet E2E suites pass with retained output.

## Devnet deployment and verification

Devnet deployment is allowed only after the local readiness checklist and security-critical tests pass. Confirm a non-production wallet and exact CLI cluster before every authority action.

The intended brief sequence is:

```bash
solana config set --url devnet
anchor build
anchor deploy --provider.cluster devnet
pnpm seed:devnet -- --admin-keypair "$SOLANA_ADMIN_KEYPAIR"
pnpm verify:devnet
pnpm package:extension:devnet
```

The actual scripts must fail closed when required values are absent or inconsistent. They must never infer a mainnet or devnet address from a familiar label.

### Devnet verification record

Capture, from actual commands/RPC:

- source commit, toolchain versions, build artifact/IDL hashes, and deploy command exit code;
- genesis hash, program ID, actual deploy/upgrade transaction signature and
  slot, program-data address, executable flag, loader-reported last-change
  slot, upgrade authority, and binary correlation;
- config PDA fields including `fee_bps = 0`, `paused = false`, configured USDC mint, token programs, and basket limit;
- each allowlist entry and its off-chain reviewer/provenance link;
- whether the fungible token is actual devnet Circle USDC or a test mint; the UI must say “Test USDC” for the latter;
- dry-run/simulation output for critical instructions;
- API/indexer cluster and lag checks;
- extension package checksum, manifest origins/permissions, and secret scan;
- one real-wallet smoke result only after user-visible economic review;
- transaction signature, explorer URL, fill receipt/event, exact balance/owner deltas, finality, and indexer convergence for any claimed demo.

Until those values are recorded, devnet deployment and demo success are **not verified**.

### Read-only deployment verifier

The repository's `verify:localnet` and `verify:devnet` commands are read-only,
fail-closed RPC observers. They do not deploy or upgrade a program, initialize
configuration, seed an allowlist, change an authority, submit a transaction, or
read a keypair. The root command fixes `DESK_VERIFY_CLUSTER`; every other
`DESK_VERIFY_*` value must be supplied deliberately for the exact environment.
Unknown verifier-prefixed variables, missing expectations, a credential-bearing
RPC URL, non-HTTPS devnet RPC, malformed accounts, partial RPC responses, or a
mismatch cause a nonzero exit.

Set these required values in the invoking process, then run the command from the
repository root:

```text
DESK_VERIFY_RPC_URL
DESK_VERIFY_GENESIS_HASH
DESK_VERIFY_PROGRAM_ID
DESK_VERIFY_ADMIN
DESK_VERIFY_UPGRADE_AUTHORITY
DESK_VERIFY_USDC_MINT
DESK_VERIFY_USDC_DECIMALS
DESK_VERIFY_USDC_CLASSIFICATION
DESK_VERIFY_MAX_GIVE_NFTS
DESK_VERIFY_ALLOWED_TOKEN_PROGRAMS
DESK_VERIFY_ALLOWLIST_JSON
```

`DESK_VERIFY_UPGRADE_AUTHORITY` is either one exact base58 address or the
literal `none`. V1 requires
`DESK_VERIFY_ALLOWED_TOKEN_PROGRAMS=TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`.
The allowlist value is a JSON array of reviewed `{kind,key,capabilities,active}`
expectations; it must be nonempty, and duplicate identities or unknown
capability bits are rejected. Do not put private RPC credentials in the URL or
copy secrets into the evidence record.

`DESK_VERIFY_USDC_CLASSIFICATION` is either `test` or `circle_devnet`.
`circle_devnet` is accepted only for devnet and requires
`DESK_VERIFY_USDC_PROVENANCE_JSON` with the exact mint and a pinned Circle
developer-documentation URL. The verifier records that operator-supplied
declaration but does not fetch the URL or independently attest the issuer.

The artifact paths may be omitted to obtain explicit failing diagnostic output,
but both are mandatory for `passed = true`:

- `DESK_VERIFY_PROGRAM_ARTIFACT` supplies the exact local `.so` candidate;
- `DESK_VERIFY_IDL` supplies the exact raw local Anchor IDL candidate.

`DESK_VERIFY_EVIDENCE_OUT` is optional. Standard output always receives the
JSON result; when this path is set, the CLI creates one new file with
no-overwrite semantics. It does not inspect Git tracking or ignore rules, so the
operator must choose `.local/` or another ignored destination and must never
stage the observation accidentally. An existing path, including an existing
symlink, is refused.

For the four optional variables above, an exported empty string is normalized
to omitted so the shared `.env` template can leave them blank. Required
`DESK_VERIFY_*` variables still reject empty values.

Run the cluster-specific command:

```bash
pnpm verify:localnet
pnpm verify:devnet
```

Across a bounded, stable finalized read window the verifier checks:

- the expected genesis hash and a non-regressing finalized context slot;
- the exact executable program account, upgradeable-loader ownership, loader
  `Program` state, and link to the derived ProgramData address;
- the ProgramData loader state, current upgrade authority, and loader-reported
  last deployment/upgrade slot;
- when a `.so` is supplied, exact on-chain program-byte correlation, allowing
  only loader account-capacity zero padding after the local artifact;
- the derived config PDA, program ownership, Anchor discriminator, exact
  175-byte Borsh layout, derived bump, admin, `paused = false`, `fee_bps = 0`,
  genesis hash, USDC mint, one classic SPL Token program, and configured basket
  limit;
- the configured classic SPL mint's owner, exact 82-byte mint layout,
  initialized state, expected decimals, and non-NFT-like supply/decimal shape;
- exhaustive discriminator-matched allowlist enumeration, rejection of every
  wrong-sized/trailing-data row, and exact-set equality (active and inactive)
  against the expected PDAs, owners, 77-byte layouts, bumps, identities,
  capabilities, and `added_by` admin; and
- the raw IDL hash, exact program address/name, exact audited V1 instruction-name
  set and derived discriminators, and the declared `ProtocolConfig`
  discriminator. `AllowlistEntry` is manually serialized by the current program
  and is therefore checked from Rust's fixed layout, not assumed to be present
  in the generated IDL account declarations.

The verifier repeats the allowlist enumeration and core-account read, requires
non-regressing context slots, and accepts only byte-identical first/last views.
This rejects a deployment that changes during verification; it does not claim
Solana supplied every RPC method in one atomic single-slot snapshot.

Treat one passing JSON record as evidence only of those stable observations in
its recorded finalized-slot window. In particular, it is **not** evidence of
any of the following:

- an initial deployment transaction, deploy command, transaction signature,
  explorer record, or uninterrupted history; the ProgramData slot can be the
  most recent upgrade rather than the initial deployment slot;
- source-to-binary reproducibility, authorship, review, or a signed release;
  local `.so` equality binds bytes only, and still needs the clean-build/source
  evidence chain;
- a deployed/on-chain IDL or full IDL semantic equivalence; instruction account
  metas/arguments and IDL field schemas are outside the deliberately narrow
  local IDL correlation;
- Circle issuance or the label “USDC”; SPL owner/layout/decimals do not prove
  issuer identity, so mint provenance remains a separately retained review;
- successful initialize/allowlist/deploy transactions, wallet behavior,
  economic settlement, rollback, browser E2E, indexer convergence, RPC
  independence, or mainnet readiness.

For devnet, a passing verifier remains only one deployment-read gate. Keep the
P1 milestone blocked until the environment register also contains the actual
deploy/upgrade transaction and explorer reference, independently reviewed mint
and allowlist provenance plus the retained exact-set verifier observation,
reproducible source/artifact/IDL linkage, decoded simulations, real-wallet
create/accept/cancel receipts and balance deltas, finalized indexer convergence,
package provenance, and the remaining security/operations approvals.

## Routine health checks

### API

- `/health` proves process liveness only.
- `/ready` must fail when required database, RPC/config, migration, or critical indexer dependencies are unhealthy according to policy.
- Monitor request rate, latency, error class, rate-limit actions, DB pool saturation, and invalid-signature counts without logging sensitive payloads.

### Indexer

- Monitor latest observed/confirmed/finalized slot, finalized lag, WebSocket reconnects, backfill queue, cursor progress, reconciliation errors, and outbox retries.
- Compare the stored program ID/genesis/config with the verified environment register.
- Periodically sample fill/cancel/maker-state/allowlist projections against RPC.

### Program and token state

- Read config pause/fee/USDC/limit and authority addresses.
- Confirm program executable/program-data and expected upgrade authority.
- Alert on config, pause, allowlist, and upgrade changes; retain transaction/slot/finality.
- Never display an offer as settled solely because an API write or submitted transaction exists.

### Extension/adapters

- Track extension version/package hash and manifest permissions.
- Scheduled adapter smoke tests are read-only, unauthenticated where possible, rate-limited, and separate DOM detection from RPC capability checks.
- A safe-failure spike is an availability incident; any suspected false resolution is a security incident.

## Change and release procedure

1. Identify the source commit and change class: program/domain, adapter/permission, API/indexer, or presentation-only.
2. Reconcile affected ADRs and threat-model entries. Canonical, authority, token-standard, fee, or finality changes require explicit review.
3. Run formatting, lint, typecheck, Rustfmt/Clippy, unit, program, API integration, extension integration/build, critical Playwright, secret, and dependency checks as applicable.
4. For program changes, rerun canonical vectors, negative matrix, rollback, replay/concurrency, and measured basket limit tests.
5. For adapter changes, follow [adapter-maintenance.md](./adapter-maintenance.md); review every new origin/permission.
6. Build from a clean checkout with the frozen lockfile and record checksums.
7. Deploy only to the explicitly verified localnet/devnet target and run the environment verification script.
8. Promote an extension package only when its API/RPC/program/cluster values match the deployment record.
9. Record actual artifacts and failures. A waived or unavailable test remains an open risk with owner and date; it is not “passed.”

## Incident classification

| Level | Examples                                                                                                | Initial response target                                                 |
| ----- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| SEV-0 | Confirmed unauthorized/partial transfer; compromised upgrade authority; malicious program binary        | Immediate containment and program-pause assessment                      |
| SEV-1 | Suspected wrong mint resolution; transaction substitution; exposed admin/user key; replay/cancel bypass | Stop writes/affected adapter; preserve evidence; urgent security review |
| SEV-2 | Indexer materially wrong/lagging; API write abuse; RPC inconsistency; devnet package misconfiguration   | Degrade to read-only/confirming; reconcile and correct                  |
| SEV-3 | Safe adapter failure, read outage, notification or advisory-value issue                                 | Disable affected feature; routine remediation                           |

The incident commander records UTC times, decision maker, observed facts, hypotheses, commands, transaction signatures, slots/commitments, affected versions, and evidence locations. Do not collect wallet secrets.

## General incident flow

1. **Detect and declare.** Assign severity and roles; open an append-only incident log.
2. **Protect users.** Disable affected UI/API writes or adapter resolution. For plausible program-level economic risk, have the authorized program operator assess and execute the reviewed pause path.
3. **Preserve evidence.** Record program/config/authority state, relevant transaction signatures and slots, package/version hashes, sanitized logs, DB snapshots under retention policy, and RPC responses from more than one configured source when possible.
4. **Establish chain truth.** Check receipts, token accounts, config, program data, and finality. Database/UI state is secondary.
5. **Contain.** Rotate exposed service credentials; quarantine a bad package; stop indexer writes if corruption is ongoing; never rotate or upgrade blindly.
6. **Correct and test.** Add a regression test, validate on localnet, then devnet. Program upgrades require authority review and artifact correlation.
7. **Recover.** Re-enable the smallest scope after objective exit criteria pass. Backfill/reconcile projections before clearing user warnings.
8. **Review.** Document root cause, impact, control gaps, owner/date, and threat-model/ADR changes.

## Program pause procedure

Use pause only for program-level economic risk, not ordinary API or adapter availability. The exact admin-client command is implementation-owned and is not invented here.

1. Confirm the operator is on the intended devnet genesis hash and program ID.
2. Read current config, program data, and authority; save the observation.
3. Build the `set_pause(true)` transaction with the reviewed admin client.
4. Decode and simulate it; confirm it targets only the expected program/config and produces no asset transfer.
5. Obtain the required authority approval/signature and submit once.
6. Confirm the finalized config state and pause event through RPC; then verify write paths show `ProtocolPaused`.
7. Leave read-only discovery available if its integrity is unaffected, with a clear incident banner.

Unpause only after root cause, regression tests, deployment/config verification, reconciliation, and security/incident-commander approval. Repeat the same decode/simulate/finality checks for `set_pause(false)`.

## Scenario procedures

### Suspected wrong marketplace mint

1. Disable economic actions for the affected adapter/route; clear cached tab contexts.
2. Preserve sanitized page evidence, adapter/extension version, route key, and any user-supplied transaction signature.
3. Determine whether the wrong mint reached a wallet review or submitted transaction by decoding transaction messages and checking chain state.
4. If a program-level exploit is plausible, assess pause. Otherwise keep the unaffected adapter and chain settlement available.
5. Capture a sanitized regression fixture, require second review, and follow the adapter release workflow before re-enabling.

### Indexer lag, gap, or false status

1. Show `confirming/indexing` and disable status-derived irreversible UI claims; do not rewrite chain state.
2. Record last cursor, latest RPC finalized slot, provider health, reconnect history, and backlog.
3. Stop a corrupt projection writer if necessary while keeping an immutable evidence snapshot.
4. Backfill from the last known-good finalized cursor with idempotent event keys.
5. Reconcile fill/cancel receipts, maker nonces, allowlist/config, and watched token accounts.
6. Resume incremental indexing and compare independent samples before declaring recovery.

### RPC provider inconsistency or outage

1. Degrade new signing actions when freshness or simulation guarantees cannot be met.
2. Compare genesis hash, slot/commitment, account values, and transaction status using a separately configured approved provider.
3. Fail over only through the provider adapter and verify the environment register; never accept a different cluster.
4. Reconcile skipped slots/events when service returns.

### API or database outage

1. Stop write endpoints cleanly and make readiness fail; do not accept offers into volatile memory.
2. Preserve database and migration state; inspect pool, disk, locks, and outbox without exposing credentials.
3. Restore from an approved backup only after validating target database and restore point.
4. Run migrations exactly once under the repository procedure, then chain reconciliation before reopening writes.
5. Read-only cached UI must clearly state freshness; it cannot claim settlement.

### Exposed service secret

1. Disable/revoke the credential at its provider and issue a least-privilege replacement.
2. Search repository history, CI logs/artifacts, packages, browser bundles, database/log stores, and incident channels for exposure scope.
3. Redeploy affected server components and invalidate webhook/session material where applicable.
4. Confirm no client-prefixed environment or extension artifact contains the replacement.

If a user, admin, deploy, or upgrade private key may be exposed, treat it at least SEV-1 (SEV-0 for confirmed upgrade compromise). Do not ask the user to share the key. Move authority/assets using a separately reviewed plan and assess program pause.

### Failed or unknown settlement submission

1. If a transaction signature exists, poll that signature; do not blindly resubmit the same economic action.
2. Check recent blockhash expiry, logs, receipt PDA, token state, and commitment.
3. If the transaction is absent/expired and the offer remains valid, rebuild with a fresh blockhash, re-simulate, and require a new acceptor transaction signature. The maker offer signature remains valid unless an invariant changed.
4. Record each submission as a separate attempt; a failed attempt does not make an otherwise valid offer terminal.

### Stale maker approval or balance

1. Disable accept with a specific stale reason after fresh RPC checks.
2. Do not repair or expand an allowance automatically.
3. Let the maker create fresh approval and, if economic bytes change, a new offer.
4. Cancellation remains on-chain receipt/minimum-nonce based; optional revoke is separate cleanup.

### Program/config/allowlist anomaly

1. Compare config/program-data/authority state with the last verified evidence record and transaction history.
2. Disable new extension/API writes and assess program pause.
3. Identify the exact authority transaction and finality. Never “correct” state with an unreviewed second transaction.
4. For allowlist removal, mark affected offers unsupported/stale and reconcile; never grandfather fills off-chain.
5. A program upgrade follows audited source-to-artifact correlation and governance approval, not an ad hoc rollback command.

## Backup and recovery expectations

- PostgreSQL backup frequency, encryption, retention, off-site location, and restore RTO/RPO are deployment decisions still unassigned.
- Backups contain discovery/presentation data, not authority or wallet keys.
- A restore does not establish current chain truth. After restoration, replay idempotent migrations, resume from a safe cursor, backfill, and reconcile finalized receipts/config/token state.
- Conduct and retain a restore drill before shared devnet reliability claims and before any mainnet proposal.

## Evidence handoff template

For each verification or incident, record:

```text
Environment:
UTC start/end:
Source commit:
Operator/reviewer role:
Command or observation:
Exit/result:
Toolchain versions:
Genesis hash:
Program ID / deploy slot / program-data hash:
Config PDA summary (pause, fee, USDC, max N):
Transaction signatures / slots / commitment:
Pre/post asset balances and owners:
API/indexer convergence:
Extension package path / checksum / manifest review:
Artifact paths:
Known failures, waivers, and owners:
```

Empty fields remain explicitly empty. Never fabricate an explorer link, status, benchmark, or passing output.
