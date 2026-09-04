# Threat model

Status: **Provisional; partial native-local candidate evidence, economic activation blocked**

Last reviewed: 2026-09-04

## Source and assurance notice

The build brief declares `/opt/data/forge/EXTENSION_MVP_SPEC.md` authoritative. That file is missing, so the brief and this threat model are provisional. Reconcile product behavior and trust assumptions when the source specification is available.

This document describes required controls. A listed mitigation is not evidence
that code, deployment, tests, or an audit exists. The explicitly linked
native-local P0 candidate is the only transaction/benchmark evidence referenced
here; it contains no live selector, reusable address, signature, key, genesis
hash, deployment, or release approval.

Mainnet deployment is out of scope and prohibited until an independent Solana program audit and the readiness gates below are complete.

## Scope

In scope:

- Collector Crypt and Phygitals pages, their untrusted DOM/data, and page navigation;
- MV3 content script, route watcher, background worker, and side panel;
- the reviewed transaction/message gates, fail-closed wallet policy, dormant
  trusted-signer handoff, and future separately authenticated signer deployment;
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
9. **Data minimization:** logs, fixtures, telemetry, and unrelated remote services omit secrets, signed transaction payloads, raw DOM, full notes, and unnecessary wallet identifiers. Intentional offer publication may send the public canonical offer and maker signature to the API. Extension-private recovery storage may retain only the exact reviewed payload and signature needed to reconcile an interrupted operation under E-07.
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

Reviewed transaction/message workflows <-> dormant handoff controller
              | session-only capability/claim; nonsecret outer correlation
Configured-build-only inert Desk signer router <-> exact-origin session protocol state
              | v1: pending -> fragment_redeemed -> claimed revision 2

Undeployed two-document Desk signer scaffold
              | A: secret, import-free/provider-free -> durable SECRET_HELLO ACK
              | full-document replace
              | B: derived one-time resume bearer -> synchronous scrub -> one RESUME
              | same-document witness -> one PROMPT_STARTED expected revision 2
              | revision-3 ACK + strict receipt -> RAM-only one-use permit
              | [UI does not request permit; no provider/session/send/activation]

Dormant proof-of-control session-state core [configured background only]
              | canonical address/page/document proof; session-only <= 15 min
              | pending -> active -> use_claimed; one exact economic request
              | irreversible/burn-on-ambiguity; raw claim/capability secrets omitted
              | v4 outer prompt reference -> provider-time correlation seam

Future raw-sign wallet adapter [activation blocker]
              | provider-time hook wired; live confirmation/provider absent
              +-----------------------------------------------> Solana runtime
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

Statuses remain **required/unverified** unless a row names narrower evidence.
Native-local candidate evidence verifies only the stated disposable harness
case; it is not browser-wallet, devnet, deployment, audit, or release evidence.

## Threat register

| ID   | Threat                                                                           | Severity | Required controls                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Verification evidence                                                             | Owner role                 | Status                                                                                                                                                      |
| ---- | -------------------------------------------------------------------------------- | -------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P-01 | Forged/substituted maker signature or Ed25519 instruction                        | Critical | Canonical rehash; reconstruct the exact compact envelope; inspect the immediately preceding Ed25519 instruction; exact maker/message layout match while the precompile verifies its embedded signature                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Wrong key/message/layout/index program tests and cross-layer envelope vector      | Program                    | Unit tested; validator integration required                                                                                                                 |
| P-02 | Cross-cluster, cross-program, or schema replay                                   | Critical | Domain tag, version, genesis hash, and program ID in signed bytes and program checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Cross-domain negative vectors/tests                                               | Domain + Program           | Required, unverified                                                                                                                                        |
| P-03 | Same offer fills twice or concurrently                                           | Critical | Deterministic fill-receipt PDA, account locks, current token checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Replay and competing-fill tests; at most one success                              | Program                    | Native-local replay/competition passed; broader deployment unverified                                                                                       |
| P-04 | Cancelled or bulk-invalidated offer fills                                        | Critical | Cancel-receipt PDA and maker minimum nonce checked at execution                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Cancel/nonce race tests                                                           | Program                    | Native-local exact/idempotent cancel passed; bulk nonce race unverified                                                                                     |
| P-05 | Non-owner or wrong named taker accepts                                           | Critical | Acceptor signer owns get source; optional taker equality                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Non-owner, stale-owner, copied-tx tests                                           | Program                    | Native-local unauthorized taker passed; remaining matrix unverified                                                                                         |
| P-06 | Destination substitution redirects give assets/USDC                              | Critical | Derive/check token-account mint and counterparty owner; reject role aliasing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | False destination/account substitution tests                                      | Program + Client           | Required, unverified                                                                                                                                        |
| P-07 | CPI failure leaves partial transfers                                             | Critical | Single instruction/transaction, checks-before-effects, checked CPI, no swallowed errors                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Deliberate mid-basket failure with exact unchanged balances                       | Program                    | Native-local late-leg rollback passed; deployment unverified                                                                                                |
| P-08 | Duplicate mints/accounts or writable aliases create unintended flows             |     High | Canonical uniqueness plus runtime account-role uniqueness                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Duplicate/cross-side/alias fuzz and program tests                                 | Domain + Program           | Required, unverified                                                                                                                                        |
| P-09 | Fake metadata/collection bypasses allowlist                                      | Critical | On-chain allowlist; derive/parse metadata; require verified collection or exact mint                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Spoofed metadata/collection tests                                                 | Program                    | Required, unverified                                                                                                                                        |
| P-10 | Unsupported pNFT/cNFT/Token-2022 behavior bypasses assumptions                   | Critical | Explicit capability matrix; token program and extension parsing; fail closed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Unsupported-standard negative matrix                                              | Program                    | Required, unverified                                                                                                                                        |
| P-11 | Wrong USDC mint/decimals/amount or hidden fee                                    | Critical | Configured exact mint; chain decimals; `u64`; checked transfers; fee `0`, no fee CPI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Wrong mint, overflow, exact delta, fee-zero tests                                 | Domain + Program           | Required, unverified                                                                                                                                        |
| P-12 | Expired offer accepted due to client/server clock                                |     High | Enforce `Clock.unix_timestamp < expiry`; UI only advisory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Equality/boundary program tests                                                   | Program                    | Native-local expired rejection passed; full boundary matrix unverified                                                                                      |
| P-13 | Stale/replaced delegate drains or misrepresents maker sources                    |     High | Exact source owner/delegate/allowance/balance checks; stale projection; warning on replacement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Revoke/replace/insufficient tests                                                 | Program + Client + Indexer | Native-local revoked delegate passed; replace/insufficient matrix unverified                                                                                |
| P-14 | Compute/account/transaction limits cause denial or unsafe hard-coded basket size |   Medium | Measure `1..N`; configure bounded max; simulate; no guessed benchmark                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Retained compute/size/account measurements                                        | Program + Client           | Native-local N=1..4 measured; candidate max 2; deployed bound unverified                                                                                    |
| E-01 | Hostile page invokes, spoofs, or proxies an extension wallet method              | Critical | No production wallet operation crosses marketplace page world; both activation flags are immutable literal `false`; configured builds accept only the exact Chrome-authenticated Desk origin/reserved tab/top-frame plus a session-only capability; an import/provider-free secret document must durably reach `fragment_redeemed`, then a distinct scrubbed resume document may consume the derived digest exactly once; provider-time `PROMPT_STARTED` re-authorizes the outer workflow/live state/TTL and exact clean active-visible resume document; blank builds expose no listener                                                                                                                                                                                           | Correct-channel/proxy tests plus real-Chromium two-document replay hygiene        | Extension                  | Two-document handoff, replay, and outer-hook tests pass while dormant; authenticated signer/provider and Chrome/Brave wallet E2E remain activation blockers |
| E-02 | Stale tab/SPA context signs for a previous asset                                 | Critical | Scope by tab/route/mint; abort on route change and after wallet prompt; clear unresolved context                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Navigation/tab-switch/race tests                                                  | Extension                  | Required, unverified                                                                                                                                        |
| E-03 | Ambiguous or drifted DOM resolves wrong mint                                     | Critical | Adapter-specific evidence; all candidates agree; RPC/capability validation; safe failure                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Conflict/missing/drift fixtures and dated smoke                                   | Extension                  | Required, unverified                                                                                                                                        |
| E-04 | Backend/page substitutes a serialized transaction                                | Critical | Client deterministic builder or semantic decode; expected program/instruction/account/amount comparison; simulation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Mutation tests for every economic field/instruction                               | Client + Extension         | Required, unverified                                                                                                                                        |
| E-05 | XSS/phishing through note, label, URL, or image                                  |     High | Plain-text rendering; URL allow rules; no raw HTML; CSP; sanitize/limit note                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | XSS fixture suite and CSP inspection                                              | Extension + API            | Required, unverified                                                                                                                                        |
| E-06 | Broad permissions or remote code expands compromise blast radius                 |     High | Exact host/connect origins; no `<all_urls>`, remote code, `eval`, inline executable script; minimal resources                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Manifest/bundle policy checks                                                     | Extension + Release        | Required, unverified                                                                                                                                        |
| E-07 | Secret or signed material persists beyond bounded private recovery scope         |     High | Persist capability/claim/resume-bearer material only in trusted-context `chrome.storage.session`; capability and digest also occur in separate exact fragments, while capability/claim cross only transient validated response memory; treat browser-owned sender/Navigation Timing/visited-history/session-restore URL retention as hostile profile data; keep A import/provider-free and leave it only by full-document replacement after durable redemption; scrub B before imports and consume its digest once; keep only digest-bound nonsecret outer correlation and exact recovery bytes; expiry forbids prompts/new sends/re-sends; require strict binding, purge, pull-only recovery, durable receipt before exact ACK, and no logging/sync/upload/provider/DOM retention | Chromium retention/replay, expiry/purge, cancellation/ACK-crash, and tamper tests | Extension                  | Focused Chromium back/forward/reload plus handoff/ACK/expiry/tamper paths pass; browser restart/history DB/session restore and release audit remain         |
| A-01 | Forged/malformed/spam offer enters discovery                                     |     High | Decode/re-encode equality, maker signature/domain checks, current validity, idempotency, rate/body limits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | API integration and abuse tests                                                   | API                        | Required, unverified                                                                                                                                        |
| A-02 | API marks fake settlement/cancel status                                          |     High | Chain-derived state only; receipt/event/nonce evidence; monotonic rules with slot/finality                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Direct-status rejection and reconciliation tests                                  | API + Indexer              | Required, unverified                                                                                                                                        |
| A-03 | Indexer misses, duplicates, or reorgs an event                                   |     High | Unique event key, durable cursor, finalized backfill/reconcile, rollback policy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Disconnect/restart/gap/reorg tests                                                | Indexer                    | Required, unverified                                                                                                                                        |
| A-04 | Compromised RPC misleads review or projection                                    |     High | Transaction simulation; consistency/freshness checks; finalized reconciliation; optional configured provider failover                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Fault-injection and lag/failover tests                                            | Client + Indexer + Ops     | Required, unverified                                                                                                                                        |
| A-05 | SQL/JSON/log injection or sensitive logging                                      |     High | Zod/schema limits, ORM parameters, safe structured logs, no raw payload/signature/note/DOM                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Fuzz/injection tests and log review                                               | API + Indexer              | Required, unverified                                                                                                                                        |
| A-06 | Webhook forgery or replay corrupts projection                                    |   Medium | Provider adapter, authenticated webhook, replay/timestamp policy, idempotency, chain reconcile                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Forged/replayed webhook tests                                                     | Indexer + Ops              | Required, unverified                                                                                                                                        |
| O-01 | Admin or upgrade key compromise                                                  | Critical | Separate cold/controlled authority, multisig for production decision, least privilege, audit trail, rotation/pause drill                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | On-chain authority observation and drill record                                   | Protocol Governance + Ops  | Required, unverified                                                                                                                                        |
| O-02 | Wrong-cluster/program/mint deployment or package                                 | Critical | Environment validation; genesis/program/config/executable verification; build target banner                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `verify:devnet` output and package manifest inspection                            | Release + Ops              | Required, unverified                                                                                                                                        |
| O-03 | Secret committed or client-bundled                                               |     High | `.gitignore`, server-only prefixes, bundle scan, repository secret scan, scoped rotation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | CI artifacts and rotation runbook test                                            | Release + Ops              | Required, unverified                                                                                                                                        |
| O-04 | Dependency/build compromise                                                      |     High | Lockfiles, pinned toolchain, audits, provenance/checksums, minimal dependencies, protected CI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Reproducible build and scan evidence                                              | Release                    | Required, unverified                                                                                                                                        |
| B-01 | Malicious note, offer spam, or notification abuse                                |   Medium | Text limits, rate limits, reporting/moderation policy, opt-in notifications                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Abuse/rate/notification tests                                                     | Product + API              | Required, unverified                                                                                                                                        |
| B-02 | Advisory price manipulates ranking or appears guaranteed                         |   Medium | Trusted-source metadata/freshness; missing value as `—`; estimates disclosure                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Ranking/freshness/copy tests                                                      | Product + API              | Required, unverified                                                                                                                                        |
| B-03 | Branding implies marketplace affiliation or physical services                    |   Medium | Mandatory non-affiliation and no-custody copy; review gate                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | UX/content review                                                                 | Product + Legal            | Required, unverified                                                                                                                                        |

For E-07, the dormant wallet-session core adds bounded public proof material:
the canonical challenge transcript, wallet signature and exact route/mint/
document bindings. Active proof state is limited to 15 minutes in its own
`TRUSTED_CONTEXTS` `chrome.storage.session` namespace so a recreated MV3 worker
can re-verify it. A one-shot provider-use record may retain exact nonsecret
request/document correlation and SHA-256 digests of the raw capability and
claim, never either raw secret. Claim persistence is irreversible: replay,
revocation, replacement and ambiguous post-commit retry cannot restore usable
authority before logical expiry. The proof and claim are never copied to
`storage.local`/`sync`, logs, telemetry, DOM, URLs or remote services;
persistence errors discard raw causes. Revoked or superseded tombstones drop
proof bytes, and browser/extension restart clears session storage. This is
local state hygiene and request consumption, not wallet-provider provenance.

### Native-local evidence scope

The tracked
[`localnet-p0` summary](../packages/localnet-p0/evidence/localnet-p0-summary.json)
comes from one disposable native Agave 2.3.0 run tied to the recorded settlement
artifact hash. It finalized nine exact frozen ALT lifecycles, successful N=1 and
N=2 settlements, targeted failure submissions, and restart preservation. It
omits keys, addresses, signatures, genesis hash, and logs. It does not activate
the extension, authenticate a wallet transport, exercise indexer convergence,
or establish a devnet/production deployment.

## Critical control details

### Signature and transaction binding

The program, not the client, recomputes the offer hash, reconstructs
`DESK_OFFER_HASH || u8(1) || offer_hash`, and parses the Ed25519 instruction
from the instructions sysvar. It checks the exact envelope, maker public key,
canonical self-contained instruction layout, and adjacency; the precompile
verifies the embedded signature. The acceptor also signs the full Solana
transaction, so a searcher cannot alter signer-bound accounts without
invalidating the transaction.

The current extension gate decodes exact transaction bytes, authenticates the
frozen ALT, and independently re-reads finalized API/RPC program, config,
receipt, allowlist, owner, delegate, balance, expiry, and source state at the
simulation, pre-prompt, post-prompt, and pre-send boundaries. Wallet invocation
remains disabled, however, so this substrate is not yet an end-to-end economic
authorization boundary. Activation still requires the authenticated transport,
complete signed-flow integration, and real browser-wallet/local-validator E2E
evidence. Opaque backend-supplied transaction messages must never be trusted.

### Atomicity and account aliasing

All semantic, authorization, capability, expiry, receipt, delegate, balance, and destination checks occur before transfers. Each transfer uses a checked token CPI and propagates errors. Writable accounts must be unique by economic role. Tests must force a later leg to fail after an earlier CPI would otherwise execute and prove transaction rollback restores all balances, owners, and receipts.

### Page isolation and wallet invocation

Every navigation gets a fresh 256-bit channel for correlating route detection,
but a value observable by page JavaScript is not authentication. The only
MAIN-world listener is a route watcher; there is no persistent `postMessage`
wallet request/response protocol, content relay, generic signing runtime method,
or installed wallet-bridge bundle. Wallet discovery and connection are disabled
and the panel stays read-only.

One-shot execution in marketplace `MAIN` world is also insufficient: a fake
wallet-shaped provider can proxy different bytes into a real wallet, retain the
malicious signature, and return a value that Desk later rejects. Post-return
byte and signature verification cannot revoke that exfiltrated signature.
Consequently, no production wallet operation crosses the marketplace page world.
The dormant handoff controller now binds reviewed transaction and message
workflows to session-only capabilities and nonsecret outer correlation, and
recovers completion or cancellation only by explicit pull. It persists a
durable outer completion/cancellation receipt before exact session ACK and
requires explicit abandonment instead of automatically re-prompting after an
ambiguous launch. Before navigation, strict receipts also carry one monotonic
clock floor through runtime capability persistence, both outer lifecycle
writes, final live authorization, and the immediate pre-navigation sample;
rollback or inclusive expiry suppresses the navigation. These controls do not
authenticate or invoke a wallet.

The inert hosted signer scaffold now separates secret redemption from every
future provider-capable module. Document A at `/extension-wallet/v1/` has no
imports or provider code; it sends `TRUSTED_SIGNER_SECRET_HELLO`, waits for the
runtime to persist `fragment_redeemed`, and only then leaves through a
full-document replace. Document B at `/extension-wallet/v1/resume/` carries the
public extension ID plus `SHA-256(UTF-8(capability))`; the digest remains a
confidential one-time bearer. Its import-free bootstrap synchronously scrubs and
verifies the clean path before loading the client; that client sends one
capabilityless
`TRUSTED_SIGNER_RESUME`. The runtime requires the reserved tab, a different
top-level document, one exact matching persisted record, and an atomic
`fragment_redeemed` to `claimed` transition. Every replay after that transition
fails, including replay from the same B document.

Real Chromium retains launch URLs in browser-owned surfaces even after
`history.replaceState`: the external-message sender snapshot and first
Navigation Timing entry are examples. A therefore may never load provider or
application code. B may not load a future provider until its resume claim is
validated. The provider-time browser check deliberately uses
`webNavigation.getFrame` to require B's exact clean current URL rather than
treating the immutable sender snapshot as evidence of scrubbing. The focused
Chromium test covers back/forward/reload replay hygiene, but visited-history
database behavior, browser restart/crash/session restore, and Chrome/Brave
wallet packages remain activation blockers.

Any economic build still requires the separately authenticated,
extension-controlled or Desk-controlled signer application and wallet adapter,
plus the pre-prompt, post-prompt, and pre-send checks specified by
[ADR A12](adr/A12-trusted-wallet-transport.md). The current dormant
provider-time `PROMPT_STARTED` path now serializes and re-authorizes the exact
outer marketplace tab/document, route/domain, reviewed action and finalized
state, then proves the claimed clean resume document is active and visible. The
configured background installs the restricted local session store/coordinator.
Version-4 outer prompt claims persist a minimum nonsecret session reference and
reconstruct its full snapshot from digest-bound workflow fields after worker
suspension. The runtime projects the exact claim ID from its validated live
capability snapshot; the provider-free helper burns that session between two
outer CAS checks. Browser/session-expiry proofs bracket the single-use capability
commit while the outer workflow lock remains held, concurrent terminal
transitions are rejected until that authorization settles, and the coordinator
requires its final ACK clock to be no earlier than the second proof timestamp.
The reference also retains the prelaunch clock floor; live request expiry is
capped by session expiry, and the durable burn's post-write time must precede
monotonic browser,
capability-persistence, and ACK clocks. New reviewed-message state is first
persisted with its prompt claim rather than as an empty deterministic-ID record.

The signer now implements the matching local gate without changing the `v1`
protocol path or wire version. This undeployed schema is replaced in lockstep,
not offered as mixed-peer backward compatibility. It accepts only a revision-2
`CLAIMED` response, sends one `PROMPT_STARTED` with `expectedRevision: 2`, and
validates the exact correlated revision-3 ACK plus
`promptStartedAtMs <= authorizedAtMs < providerExpiresAtMs`. The import-free
bootstrap installs lifecycle guards before dynamic import and passes a frozen
exact-`Document` guard to the client. An identity-only witness bound before the
asynchronous RESUME must remain the same clean, top-level, opener-free, visible,
focused document at prompt dispatch, ACK receipt, and immediate pre-provider
entry. Lifecycle loss permanently invalidates it, including during application
chunk loading, and local timestamps must remain monotonic and before both
deadlines. The prompt attempt is latched before dispatch; an accepted ACK creates
an opaque RAM-only `WeakMap` permit that is burned before final checks and
synchronous callback entry. The main/UI never requests that permit.

The generic synchronous helper guarantees callback entry, not that the callback
actually invokes the intended provider method before doing other work. Before
activation it must be replaced by, or bound to, a pinned concrete adapter with
no `await`, `.then`, import, discovery, storage, network, or user callback between
the final check and provider call, enforced by an AST test and real-wallet E2E.
There is still no live wallet-confirmation creation path, provider-established
wallet session, deployed signer origin, provider/SDK, signing, or real-wallet
E2E. `TRUSTED_WALLET_TRANSPORT_AVAILABLE` and `ECONOMIC_ACTIONS_ENABLED` must
remain literal `false` until those controls exist and pass a fresh review.

### Chain projection

WebSocket events may provide latency, not final truth. The current HTTP source
stores observed slot and commitment, uses a unique `(transaction signature,
instruction index, event index)` key, persists stream cursors, and performs
finalized cursor backfill/restart recovery. Deployment-backed disconnect/lag
evidence, complete receipt/config/token reconciliation, WebSocket handoff, and
provider failover remain incomplete. UI may say “confirming/indexing”; it may
not promote a server assertion directly to settled.

## Privacy and data handling

- Do not request or store a seed phrase or private key under any circumstance.
- Do not place admin keys, RPC webhook secrets, database credentials, or extension signing keys in client-prefixed environment variables.
- A trusted-signer capability, its derived resume digest, and signer-document
  claim may be persisted only in trusted-context `chrome.storage.session`. The
  capability and resume bearer separately appear in their two exact signer URL
  fragments; the validated resume response also carries capability and claim in
  transient memory. None may enter `chrome.storage.local`, a public workflow
  projection, application storage, a log, analytics, or a backend request. The
  outer workflow may retain only separately digest-bound, nonsecret lifecycle
  correlation.
- Treat both URL values as confidential authority. The secret-bearing A
  document must remain import-free/provider-free and may leave only through a
  full-document replacement after durable redemption. B must synchronously
  scrub its resume fragment before
  importing the client, then atomically consume that bearer once before any
  future provider load. `history.replaceState` changes the current URL but does
  not erase browser-owned `MessageSender.url`, Navigation Timing, visited
  history, crash, or session-restore surfaces. Back/forward/reload replay is
  focused-tested; browser restart/history-database/session-restore behavior
  remains activation evidence.
- To prevent duplicate prompts or ambiguous resubmission after an MV3 worker interruption, extension-private `chrome.storage.local` may temporarily hold the exact reviewed command, canonical/message bytes, signed transaction bytes, and public signature needed for recovery. Every record is operation- and signer-bound, size-limited, and validated before use. Resource expiry permanently forbids any wallet prompt, new send, re-send, or other economic authorization. If the exact signature was already attempted, the record may only poll and terminalize that signature without another side effect until all use ends at 24 hours. It is physically removed by the next successful background startup/housekeeping purge. A closed or continuously dormant browser can defer physical deletion; no expired record may authorize or resume an economic operation. It must not contain a private key, seed phrase, wallet provider object, raw DOM, or unrelated browsing data.
- Recovery material is local browser-profile data, not a secret vault. Do not sync it, upload it as a recovery record, send it to analytics, or write it to logs. Intentional publication of the public canonical offer and maker signature to the offer API is a separate protocol action, not recovery synchronization. A browser-profile/extension compromise remains capable of reading public signed material before physical purge; exact intent binding, short usability, and startup purge limit the blast radius but do not make the profile trusted.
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

Native-local P0 candidate (narrow harness scope only):

- [x] N=1 and N=2 each passed three native simulations and one finalized
      execution with isolated takers and every destination ATA initially absent.
- [x] N=3 was the immediate first failure at 1258 bytes, rejected before
      simulation/program/config; local candidate max is 2.
- [x] Nine exact per-offer ALTs finalized create/extend/freeze and remained
      consistent after validator restart.
- [x] Finalized replay, unauthorized-taker, expiry, revoked-delegate, cancel,
      late-leg rollback, and competing-fill cases produced the expected state.
- [ ] An authenticated browser-wallet transport and extension
      simulate/sign/send/finalized E2E exist. Economic actions remain disabled.
- [x] The dormant hosted signer channel has strict origin/sender/request schemas
      and one-shot redemption/resume/prompt transitions. Configured builds
      persist capability, resume digest, and claim secrets in
      trusted-context-only session storage; default builds expose neither an
      external web messaging match nor a listener, and all builds contain no
      provider call.
- [x] The undeployed two-document signer scaffold keeps A import-free and
      provider-free through durable `fragment_redeemed`, replaces A with a full
      navigation, synchronously scrubs B before its client import, and rejects
      every resume replay. A focused real-Chromium persistent-context test
      records sender/Navigation Timing retention and passes back/forward/reload
      replay hygiene without loading a wallet.
- [x] Reviewed transaction and message workflows implement session-only internal
      issuance, digest-bound nonsecret outer correlation, pull-only completion
      and cancellation recovery, explicit ambiguous-launch abandonment, and
      crash-safe durable receipt before exact session ACK. Both immutable flags
      remain literal `false`.
- [x] The dormant provider-time `PROMPT_STARTED` transition re-authorizes the
      exact live outer workflow/document, route/domain/action/finalized state,
      inclusive TTL, and active-visible clean resume document before durable
      ACK.
- [x] The wallet-session state core canonicalizes and re-verifies a
      short-lived exact account/page/document proof in trusted-context-only
      session storage, with replay, revoke, supersede, hostile-state and worker-
      recreation tests. It also irreversibly persists one exact request-bound
      provider-use claim with adversarial race, expiry, clock and ambiguous-
      write coverage. Configured background builds persist its minimum reference
      inside version-4 outer prompt claims and invoke the correlation helper
      between exact workflow CAS checks. Request expiry cannot exceed session
      expiry; prelaunch and post-write clocks remain explicit monotonic floors;
      recovery remains session-free. The helper stays provider-free and
      non-authorizing by itself.
- [x] Legacy direct transaction and message-signing callback APIs are removed.
      Reviewed workflows expose only configured trusted-signer launch/recovery
      and explicit no-prompt abandonment, while the wallet-transport policy
      exposes no callable provider operation.
- [x] The dormant signer-side gate accepts only the exact revision-2 claim and
      correlated revision-3 prompt ACK receipt, preserves a pre-RESUME clean
      same-document/lifecycle witness and monotonic deadlines, latches one
      prompt attempt, and burns its opaque RAM-only permit before synchronous
      callback entry. The main/UI does not request it and no provider is present.
- [ ] The deployed signer origin, live provider-established wallet session,
      trusted confirmation/creation UI, raw-sign adapter, visited-history/
      browser-restart/crash/session-restore/BFCache evidence, and real Chrome/
      Brave wallet E2E pass a fresh security review. The generic callback helper
      must first be replaced by, or bound to, a pinned concrete provider adapter
      with no asynchronous/import/discovery/storage/network/user-callback gap
      after the final check, enforced by an AST test and real-wallet E2E.
      Activation is forbidden until this passes.

Before any devnet demo is represented as complete:

- [ ] Cross-language canonical golden vectors pass byte-for-byte.
- [ ] Program negative/rollback/replay/concurrency matrix passes.
- [ ] No marketplace wallet transport is packaged or callable; correct-channel,
      proxy-provider, and stale-navigation tests prove zero wallet calls.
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
