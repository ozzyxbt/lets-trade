# Threat model

Status: **Provisional; controls not yet verified**

Last reviewed: 2026-08-26

## Source and assurance notice

The build brief declares `/opt/data/forge/EXTENSION_MVP_SPEC.md` authoritative. That file is missing, so the brief and this threat model are provisional. Reconcile product behavior and trust assumptions when the source specification is available.

This document describes required controls. A listed mitigation is not evidence that code, deployment, tests, or an audit exists. There are no recorded live selectors, program IDs, cluster addresses, benchmark results, transactions, or release approvals here.

Mainnet deployment is out of scope and prohibited until an independent Solana program audit and the readiness gates below are complete.

## Scope

In scope:

- Collector Crypt and Phygitals pages, their untrusted DOM/data, and page navigation;
- MV3 content script, route watcher, background worker, and side panel;
- the reviewed transaction gate and future one-shot wallet invocation;
- canonical offer encoder/decoder and transaction builders;
- Fastify API, PostgreSQL, outbox/jobs, indexer, RPC/WebSocket/provider adapters;
- the `desk_settlement` Anchor program, PDAs, token/metadata CPI boundaries, allowlist, pause, and upgrade authority;
- localnet/devnet build, seed, deploy, package, and operational workflows.

Out of scope as product functionality, but still considered as potential false claims: physical custody/shipping/grading/redemption, fiat, EVM/cross-chain, marketplace affiliation, and guaranteed value.

## Security objectives

1. **Authorization:** only the current target-NFT owner, and the named taker when present, can accept.
2. **Intent integrity:** executed assets, directions, amount, cluster, program, expiry, nonce, and parties exactly match maker-signed canonical bytes.
3. **Atomicity:** either every signed leg transfers and a fill receipt is created, or no economic/state effect persists.
4. **No replay:** a filled, exactly cancelled, bulk-invalidated, or expired offer cannot settle.
5. **No custody:** extension and backend never receive seed phrases, private keys, or unilateral transfer authority.
6. **Target integrity:** page drift or hostile DOM cannot silently select another mint.
7. **Fail-closed capability:** unsupported token standards, extensions, allowlist state, or ambiguous pages cannot settle.
8. **Projection integrity:** API/UI never present `settled` without chain evidence and preserve finality/reorg context.
9. **Data minimization:** logs, storage, fixtures, and telemetry omit secrets, signed raw payloads, raw DOM, full notes, and unnecessary wallet identifiers.
10. **Operational recoverability:** authorized operators can pause safely, diagnose, reconcile, rotate exposed credentials, and preserve evidence.

## Assets to protect

| Asset                                | Required property                                                                         |
| ------------------------------------ | ----------------------------------------------------------------------------------------- |
| User NFTs and USDC                   | No unauthorized, misdirected, partial, or fee-bearing transfer                            |
| Maker signature and approvals        | Bound to exact V1 intent; cannot be replayed across cluster/program or after cancellation |
| Acceptor signature                   | Applied only to the reviewed deterministic transaction                                    |
| Page-to-mint context                 | Exact per tab/route/navigation; ambiguity never promoted                                  |
| Protocol configuration/allowlist     | Authenticated, auditable, fee `0`, least-privilege administration                         |
| Fill/cancel receipts and maker nonce | Deterministic and resistant to substitution/reinitialization                              |
| Offer/indexer records                | Idempotent, correctly finalized, and recoverable after gaps/reorgs                        |
| Wallet and operator secrets          | Never enter browser storage, repository, logs, fixtures, client bundles, or database      |
| Notes, URLs, labels, telemetry       | Treated as untrusted; minimized and safely rendered                                       |
| Release evidence                     | Reproducible and authentic, never inferred from a design brief                            |

## Architecture and trust boundaries

```text
Untrusted marketplace page / DOM / page JS
              |
       MAIN-world route watcher (navigation signals only; no wallet methods)
              | postMessage: untrusted route signal + channel + schema
       isolated content script
              | validated runtime messages, tab + route scoped
       MV3 background worker <-> side panel
              | HTTPS / validated JSON
       API + PostgreSQL <-> Solana RPC/provider
              | chain observations, not settlement authority
       indexer/reconciler

Future one-shot wallet signer -- signed transaction -------------> Solana runtime
Maker signMessage -> DESK_OFFER_HASH/v1/hash envelope -> Ed25519 precompile -> desk_settlement program
                                                        -> token/metadata programs
```

Trust changes at every arrow. “Same extension,” TLS, or a successful RPC response does not remove schema, identity, freshness, or semantic validation.

### Trusted computing base

The minimum trusted base for economic safety is Solana runtime consensus, the deployed settlement program and its upgrade authority, the configured token/metadata programs, wallet signer behavior, and correct client review/transaction construction. API, indexer, RPC provider, marketplace page, and advisory-value provider remain untrusted or independently checked for authorization decisions.

## Adversaries and capabilities

- A malicious marketplace page can alter DOM, history state, globals, frames, and `postMessage` traffic.
- A compromised or malicious extension dependency can read accessible data or alter built transaction intent.
- A remote attacker can send malformed/replayed API requests, scrape public endpoints, exhaust RPC/DB capacity, and attempt injection.
- A maker can sign conflicting offers, revoke delegation, spend assets, publish malicious notes, and race fills.
- An acceptor or searcher can copy, reorder, simulate, or front-run visible transactions.
- A malicious RPC/provider can lie, omit events, delay data, reorder subscriptions, or serve inconsistent commitments.
- A compromised admin/upgrade key can change allowlist/config or deploy malicious program code.
- An operator can accidentally use the wrong cluster, program, USDC mint, keypair, or release artifact.

The model does not assume a compromised browser OS, wallet extension, Solana consensus, or user-approved malicious program upgrade can be fully mitigated by this application. Those are residual/systemic risks requiring minimization, detection, and operational controls.

## Risk scale

- **Critical:** plausible unauthorized or partial asset transfer, widespread signing compromise, or malicious program upgrade.
- **High:** targeted economic-intent violation, replay/cancellation bypass, persistent false resolution, or serious secret exposure.
- **Medium:** integrity/availability/privacy impact with bounded economic preconditions.
- **Low:** limited inconvenience or low-sensitivity disclosure.

All statuses below are **required/unverified** until linked tests, code review, deployment observations, and where applicable audit evidence exist.

## Threat register

| ID   | Threat                                                                           | Severity | Required controls                                                                                                                                                                                      | Verification evidence                                                        | Owner role                 | Status                                      |
| ---- | -------------------------------------------------------------------------------- | -------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | -------------------------- | ------------------------------------------- |
| P-01 | Forged/substituted maker signature or Ed25519 instruction                        | Critical | Canonical rehash; reconstruct the exact compact envelope; inspect the immediately preceding Ed25519 instruction; exact maker/message layout match while the precompile verifies its embedded signature | Wrong key/message/layout/index program tests and cross-layer envelope vector | Program                    | Unit tested; validator integration required |
| P-02 | Cross-cluster, cross-program, or schema replay                                   | Critical | Domain tag, version, genesis hash, and program ID in signed bytes and program checks                                                                                                                   | Cross-domain negative vectors/tests                                          | Domain + Program           | Required, unverified                        |
| P-03 | Same offer fills twice or concurrently                                           | Critical | Deterministic fill-receipt PDA, account locks, current token checks                                                                                                                                    | Replay and competing-fill tests; at most one success                         | Program                    | Required, unverified                        |
| P-04 | Cancelled or bulk-invalidated offer fills                                        | Critical | Cancel-receipt PDA and maker minimum nonce checked at execution                                                                                                                                        | Cancel/nonce race tests                                                      | Program                    | Required, unverified                        |
| P-05 | Non-owner or wrong named taker accepts                                           | Critical | Acceptor signer owns get source; optional taker equality                                                                                                                                               | Non-owner, stale-owner, copied-tx tests                                      | Program                    | Required, unverified                        |
| P-06 | Destination substitution redirects give assets/USDC                              | Critical | Derive/check token-account mint and counterparty owner; reject role aliasing                                                                                                                           | False destination/account substitution tests                                 | Program + Client           | Required, unverified                        |
| P-07 | CPI failure leaves partial transfers                                             | Critical | Single instruction/transaction, checks-before-effects, checked CPI, no swallowed errors                                                                                                                | Deliberate mid-basket failure with exact unchanged balances                  | Program                    | Required, unverified                        |
| P-08 | Duplicate mints/accounts or writable aliases create unintended flows             |     High | Canonical uniqueness plus runtime account-role uniqueness                                                                                                                                              | Duplicate/cross-side/alias fuzz and program tests                            | Domain + Program           | Required, unverified                        |
| P-09 | Fake metadata/collection bypasses allowlist                                      | Critical | On-chain allowlist; derive/parse metadata; require verified collection or exact mint                                                                                                                   | Spoofed metadata/collection tests                                            | Program                    | Required, unverified                        |
| P-10 | Unsupported pNFT/cNFT/Token-2022 behavior bypasses assumptions                   | Critical | Explicit capability matrix; token program and extension parsing; fail closed                                                                                                                           | Unsupported-standard negative matrix                                         | Program                    | Required, unverified                        |
| P-11 | Wrong USDC mint/decimals/amount or hidden fee                                    | Critical | Configured exact mint; chain decimals; `u64`; checked transfers; fee `0`, no fee CPI                                                                                                                   | Wrong mint, overflow, exact delta, fee-zero tests                            | Domain + Program           | Required, unverified                        |
| P-12 | Expired offer accepted due to client/server clock                                |     High | Enforce `Clock.unix_timestamp < expiry`; UI only advisory                                                                                                                                              | Equality/boundary program tests                                              | Program                    | Required, unverified                        |
| P-13 | Stale/replaced delegate drains or misrepresents maker sources                    |     High | Exact source owner/delegate/allowance/balance checks; stale projection; warning on replacement                                                                                                         | Revoke/replace/insufficient tests                                            | Program + Client + Indexer | Required, unverified                        |
| P-14 | Compute/account/transaction limits cause denial or unsafe hard-coded basket size |   Medium | Measure `1..N`; configure bounded max; simulate; no guessed benchmark                                                                                                                                  | Retained compute/size/account measurements                                   | Program + Client           | Required, unverified                        |
| E-01 | Hostile page invokes or spoofs an extension wallet method                        | Critical | No persistent page wallet bridge or wallet runtime methods; reviewed signing fails closed; future invocation must be one-shot and signature-authenticated                                              | Correct-channel malicious-page/no-provider-invocation browser test           | Extension                  | Implemented; browser test passing           |
| E-02 | Stale tab/SPA context signs for a previous asset                                 | Critical | Scope by tab/route/mint; abort on route change and after wallet prompt; clear unresolved context                                                                                                       | Navigation/tab-switch/race tests                                             | Extension                  | Required, unverified                        |
| E-03 | Ambiguous or drifted DOM resolves wrong mint                                     | Critical | Adapter-specific evidence; all candidates agree; RPC/capability validation; safe failure                                                                                                               | Conflict/missing/drift fixtures and dated smoke                              | Extension                  | Required, unverified                        |
| E-04 | Backend/page substitutes a serialized transaction                                | Critical | Client deterministic builder or semantic decode; expected program/instruction/account/amount comparison; simulation                                                                                    | Mutation tests for every economic field/instruction                          | Client + Extension         | Required, unverified                        |
| E-05 | XSS/phishing through note, label, URL, or image                                  |     High | Plain-text rendering; URL allow rules; no raw HTML; CSP; sanitize/limit note                                                                                                                           | XSS fixture suite and CSP inspection                                         | Extension + API            | Required, unverified                        |
| E-06 | Broad permissions or remote code expands compromise blast radius                 |     High | Exact host/connect origins; no `<all_urls>`, remote code, `eval`, inline executable script; minimal resources                                                                                          | Manifest/bundle policy checks                                                | Extension + Release        | Required, unverified                        |
| E-07 | Secret or signed material persists in browser storage/logs                       |     High | Store only minimal public recovery data; redact signature/canonical bytes/raw DOM/provider object                                                                                                      | Storage/telemetry audit and secret scan                                      | Extension                  | Required, unverified                        |
| A-01 | Forged/malformed/spam offer enters discovery                                     |     High | Decode/re-encode equality, maker signature/domain checks, current validity, idempotency, rate/body limits                                                                                              | API integration and abuse tests                                              | API                        | Required, unverified                        |
| A-02 | API marks fake settlement/cancel status                                          |     High | Chain-derived state only; receipt/event/nonce evidence; monotonic rules with slot/finality                                                                                                             | Direct-status rejection and reconciliation tests                             | API + Indexer              | Required, unverified                        |
| A-03 | Indexer misses, duplicates, or reorgs an event                                   |     High | Unique event key, durable cursor, finalized backfill/reconcile, rollback policy                                                                                                                        | Disconnect/restart/gap/reorg tests                                           | Indexer                    | Required, unverified                        |
| A-04 | Compromised RPC misleads review or projection                                    |     High | Transaction simulation; consistency/freshness checks; finalized reconciliation; optional configured provider failover                                                                                  | Fault-injection and lag/failover tests                                       | Client + Indexer + Ops     | Required, unverified                        |
| A-05 | SQL/JSON/log injection or sensitive logging                                      |     High | Zod/schema limits, ORM parameters, safe structured logs, no raw payload/signature/note/DOM                                                                                                             | Fuzz/injection tests and log review                                          | API + Indexer              | Required, unverified                        |
| A-06 | Webhook forgery or replay corrupts projection                                    |   Medium | Provider adapter, authenticated webhook, replay/timestamp policy, idempotency, chain reconcile                                                                                                         | Forged/replayed webhook tests                                                | Indexer + Ops              | Required, unverified                        |
| O-01 | Admin or upgrade key compromise                                                  | Critical | Separate cold/controlled authority, multisig for production decision, least privilege, audit trail, rotation/pause drill                                                                               | On-chain authority observation and drill record                              | Protocol Governance + Ops  | Required, unverified                        |
| O-02 | Wrong-cluster/program/mint deployment or package                                 | Critical | Environment validation; genesis/program/config/executable verification; build target banner                                                                                                            | `verify:devnet` output and package manifest inspection                       | Release + Ops              | Required, unverified                        |
| O-03 | Secret committed or client-bundled                                               |     High | `.gitignore`, server-only prefixes, bundle scan, repository secret scan, scoped rotation                                                                                                               | CI artifacts and rotation runbook test                                       | Release + Ops              | Required, unverified                        |
| O-04 | Dependency/build compromise                                                      |     High | Lockfiles, pinned toolchain, audits, provenance/checksums, minimal dependencies, protected CI                                                                                                          | Reproducible build and scan evidence                                         | Release                    | Required, unverified                        |
| B-01 | Malicious note, offer spam, or notification abuse                                |   Medium | Text limits, rate limits, reporting/moderation policy, opt-in notifications                                                                                                                            | Abuse/rate/notification tests                                                | Product + API              | Required, unverified                        |
| B-02 | Advisory price manipulates ranking or appears guaranteed                         |   Medium | Trusted-source metadata/freshness; missing value as `—`; estimates disclosure                                                                                                                          | Ranking/freshness/copy tests                                                 | Product + API              | Required, unverified                        |
| B-03 | Branding implies marketplace affiliation or physical services                    |   Medium | Mandatory non-affiliation and no-custody copy; review gate                                                                                                                                             | UX/content review                                                            | Product + Legal            | Required, unverified                        |

## Critical control details

### Signature and transaction binding

The program, not the client, recomputes the offer hash, reconstructs
`DESK_OFFER_HASH || u8(1) || offer_hash`, and parses the Ed25519 instruction
from the instructions sysvar. It checks the exact envelope, maker public key,
canonical self-contained instruction layout, and adjacency; the precompile
verifies the embedded signature. The acceptor also signs the full Solana
transaction, so a searcher cannot alter signer-bound accounts without
invalidating the transaction.

The current extension gate can decode transaction bytes and compare them with
caller-supplied reviewed instruction objects, but that is not yet an end-to-end
economic authorization boundary and wallet invocation remains disabled. Before
activation, the extension must derive the reviewed intent from independently
validated API/RPC state and compare every program ID, instruction, resolved
account role, mint, amount, recipient, cluster, and fee field after any wallet
prompt. Opaque backend-supplied transaction messages must never be trusted.

### Atomicity and account aliasing

All semantic, authorization, capability, expiry, receipt, delegate, balance, and destination checks occur before transfers. Each transfer uses a checked token CPI and propagates errors. Writable accounts must be unique by economic role. Tests must force a later leg to fail after an earlier CPI would otherwise execute and prove transaction rollback restores all balances, owners, and receipts.

### Page isolation and wallet invocation

Every navigation gets a fresh 256-bit channel for correlating route detection,
but a value observable by page JavaScript is not authentication. The only
MAIN-world listener is a route watcher; there is no persistent `postMessage`
wallet request/response protocol, content relay, generic signing runtime method,
or installed wallet-bridge bundle. Wallet discovery and connection are disabled
and the panel stays read-only.

Any future economic build must invoke a wallet only after exact local review via
a one-shot MAIN-world mechanism that does not expose a reusable page capability.
The isolated/background side must compare the returned message bytes and verify
the expected wallet's Ed25519 signature itself. Tab, route, mint, origin,
cluster, program, blockhash, chain state, and lookup-table state must be checked
again after any prompt.

### Chain projection

WebSocket events provide latency, not final truth. The indexer stores observed slot and commitment, uses a unique `(transaction signature, instruction index, event index)` key, persists stream cursors, backfills gaps, and reconciles receipts/config/token state at finalized commitment according to a documented policy. UI may say “confirming/indexing”; it may not promote a server assertion directly to settled.

## Privacy and data handling

- Do not request or store a seed phrase or private key under any circumstance.
- Do not place admin keys, RPC webhook secrets, database credentials, or extension signing keys in client-prefixed environment variables.
- Pseudonymize wallet addresses in telemetry by default; salt/rotation and retention need an operational policy before collection.
- Never send canonical bytes, signatures, full notes, raw DOM, authorization headers, wallet provider objects, or signed raw transactions to analytics.
- Sanitize captured marketplace fixtures and document provenance/reviewer.
- Public blockchain data remains public; UI privacy copy must not imply transaction anonymity.

## Residual and accepted MVP risks

These risks remain even after the required controls work:

- The on-chain allowlist depends on administrator verification that an asset/collection represents a vaulted slab; the program does not prove physical custody.
- Maker assets remain spendable and delegations replaceable, so open offers can become stale and availability is not guaranteed.
- Discovery and notes depend on a centralized API; outage can hide offers without endangering custody.
- Marketplace changes can disable resolution until fixtures and adapters are updated.
- RPC/provider lag can delay or temporarily misproject state; execution checks are still on-chain.
- Wallet/OS compromise and user approval of a malicious program upgrade are outside application-level prevention.
- Price/oracle estimates can be missing, stale, or wrong and must never be presented as fair-value guarantees.

## Security validation gates

Before any devnet demo is represented as complete:

- [ ] Cross-language canonical golden vectors pass byte-for-byte.
- [ ] Program negative/rollback/replay/concurrency matrix passes.
- [ ] No persistent wallet bridge is packaged; correct-channel malicious-page and stale-navigation tests pass.
- [ ] Both marketplace fixture matrices pass without generic fallback.
- [ ] API signature/idempotency/rate/reconcile tests pass against real PostgreSQL and local validator.
- [ ] Secret, dependency, manifest, CSP, and client-bundle scans are retained.
- [ ] Devnet program/config/authority and transaction evidence are recorded from observation.

Before a mainnet proposal:

- [ ] The missing authoritative product specification has been reconciled.
- [ ] An independent Solana program audit is complete and findings are resolved or formally accepted.
- [ ] Admin and upgrade authorities use reviewed production controls; pause and recovery drills have evidence.
- [ ] The maximum basket size has measured compute/account/message margins under the exact deployed build.
- [ ] RPC/indexer monitoring, SLOs, paging, reorg policy, backups, and restore drill are operating.
- [ ] Privacy, legal, marketplace branding/terms, abuse, and allowlist-governance reviews are approved.
- [ ] Reproducible release package, source commit, program artifact, IDL, checksums, and on-chain program data are matched.

## Review cadence and change triggers

Review this threat model before enabling a new token standard, modifying canonical bytes/signing, adding a wallet method, widening extension origins, changing program/admin authority, introducing fees, changing indexer finality, or proposing mainnet. Every incident or high-severity finding must add a regression test and update the risk register with an accountable role and evidence link.
