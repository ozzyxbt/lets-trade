# Extension MVP TODO

Status: current working-tree checkpoint, 2026-09-05. A checked item means the
named implementation or narrowly scoped local evidence exists; it does not mean
the extension is release-ready or deployed.

## Product boundary

- Canonical V1 retains the protocol-valid USDC-only offer form.
- The Desk composer intentionally requires 1–2 maker NFTs and allows optional
  maker-funded USDC. Marketplace-native cash offers may later appear as
  external, read-only records; they do not change Desk settlement semantics.
- Economic actions stay disabled until the P0 signing and end-to-end blockers
  below are complete.

## P0 — safe local economic flow

- [x] Resolve supported Collector Crypt and Phygitals routes/mints with
      adapter-specific evidence and safe failure.
- [x] Render wallet-disconnected, read-only offer, inbox, cancellation-review,
      and owned-asset surfaces.
- [x] Invalidate pending marketplace lookups on navigation, unresolved detection,
      or a newer candidate; stale RPC successes and failures cannot replace the
      current context.
- [x] Expose cursor pagination for offers, inbox, and owned-asset/composer lists
      with explicit loading/retry and loaded-count labels.
- [x] Build canonical composer drafts with exact decimal-to-`u64` conversion,
      chain-time expiry, CSPRNG salt, bounded note, deterministic ordering, and
      the 1–2 NFT plus optional USDC product rule.
- [x] Run finalized preflight for program/config, fee `0`, pause state, maker
      state, receipts, allowlist/capability, metadata, ownership, delegation,
      balances, destinations, expiry, and configured USDC.
- [x] Plan exact per-offer ALT create/extend/freeze steps, authenticate the
      frozen finalized snapshot, persist the offer-table binding in the API,
      and reject mismatched or mutable tables.
- [x] Retain disposable native-local evidence for nine exact frozen ALT
      lifecycles and the current local `max_give_nfts = 2` candidate. See the
      [sanitized localnet summary](../packages/localnet-p0/evidence/localnet-p0-summary.json).
- [x] Persist extension-private, exact-bound reviewed workflows with a 24-hour
      usability cap, prepare/simulate/sign/send phase ordering, single-flight
      claims, expiry, ambiguity handling, interruption recovery, context
      rechecks, and terminal idempotency.
- [x] Establish canonical/program, API/database, Solana-client, and indexer
      foundations for offer validation and chain-derived lifecycle projection.
- [x] Coordinate offer insertion with indexed events and replay stored finalized
      receipt/maker-nonce evidence so either arrival order preserves the correct
      offer status.
- [x] Select and test the default-off trusted-channel scaffold: exact HTTPS
      external-connect origin, one-shot capability/request digest, exact Chrome
      tab/two-document/top-frame binding, durable secret-fragment redemption,
      one-shot derived-digest resume, and a persist-before-prompt transition
      contract. It contains no provider call and does not activate signing.
- [x] Add the configured-build-only external-message runtime and revisioned
      `chrome.storage.session` adapter: trusted-context-only storage, strict
      sender/document binding, serialized persist-before-ACK transitions,
      malformed/expired cleanup, and worker-suspension recovery. Blank builds
      register no external listener; completions remain unverified transport
      input and no capability issuance or provider call is externally exposed.
- [x] Integrate reviewed transaction and message workflows with dormant
      trusted-signer handoff: internally issued session-only capabilities,
      digest-bound nonsecret outer correlation, pull-only completion and
      cancellation recovery, explicit ambiguous-launch abandonment, and
      crash-safe durable-result/cancellation persistence before exact session
      ACK. A strict receipt chain keeps runtime issuance, both outer writes,
      final live authorization, and the immediate pre-navigation sample
      monotonic and before inclusive expiry. Unit tests exercise these paths;
      both immutable activation flags remain literal `false`, so they cannot
      reach a wallet provider.
- [x] Add the dormant serialized provider-time `PROMPT_STARTED` authorizer:
      exact outer request/workflow reconstruction, fresh semantic/domain/action,
      ownership and ALT checks, exact workflow/capability CAS, inclusive TTL,
      exact inactive marketplace document, and active-visible claimed resume
      document at its clean current URL. Configured builds alone add
      `webNavigation`; blank builds remain unchanged. A valid exact wallet
      session is now irreversibly claimed in this dormant path, but no runtime
      confirmation/session-creation command or provider exists and both
      activation flags remain false.
- [x] Add the dormant authenticated-wallet proof/state substrate: canonical
      exact-address/origin/route/mint/chain/document challenge bytes, bounded
      challenge/session TTLs, Ed25519 re-verification after worker recreation,
      one-shot activation, revisioned revoke/supersede, and a dedicated
      trusted-context-only `chrome.storage.session` adapter. Focused unit tests
      cover replay, cross-instance races, hostile state, write failure and
      inclusive expiry. By itself it cannot authorize a provider prompt.
- [x] Add the dormant one-shot provider-use claim to the wallet-session core:
      `active` revision 1 irreversibly becomes `use_claimed` revision 2 before
      return, bound to the exact economic request, account, marketplace/signer
      documents and request/session expiry. Raw capability and claim secrets are
      not persisted. Focused tests cover duplicate and cross-instance replay,
      claim/revoke/supersede races, hostile state, clock rollback, exact expiry,
      ambiguous writes and worker recreation.
- [x] Add the dormant provider-free prompt-correlation seam. The runtime projects
      the raw claim ID only from its validated claimed-to-prompt-started snapshot,
      and a separate helper atomically burns one exact revision-1 prelaunch
      session snapshot into the existing request-bound use claim. It performs no
      provider call. A durable claim remains non-authorizing until the outer
      workflow checks, final browser proof, and transport capability CAS also
      succeed.
- [x] Persist the minimum exact prelaunch-session reference inside version-4
      transaction and reviewed-message prompt claims, reconstruct it only from
      the digest-bound outer account/page/document values after worker restart,
      and install the correlation helper in configured background builds. New
      prompts require the current side-panel document and an active exact-bound
      session; provider time performs outer CAS, irreversible session burn,
      outer CAS, pre-commit browser/session proof, capability commit, and
      post-commit browser/session proof in that order. The persisted prelaunch
      time is a monotonic floor, request expiry is capped by session expiry, and
      a single-use commit keeps the outer lock through exact capability CAS and
      persistence. Concurrent terminal transitions are rejected until
      authorization settles; the post-commit proof timestamp advances the ACK
      floor, and a final coordinator clock sample gates ACK creation. Those
      checks cannot roll clocks back or acknowledge at either boundary. A new
      reviewed-message workflow writes its prompt claim atomically with initial
      creation.
      Recovery remains pull-only and does not require a still-live session.
      Obsolete workflow versions are purged, public projections expose none of
      the reference, and both immutable activation flags remain literal `false`.
- [x] Add the undeployed two-document signer scaffold. Secret-bearing document A
      is import-free/provider-free through durable `fragment_redeemed` and then
      replaced by full navigation; document B synchronously scrubs its derived
      one-time bearer before client import, consumes it through exactly one
      `TRUSTED_SIGNER_RESUME`, and rejects replay. Focused real-Chromium evidence
      covers browser-owned sender/Navigation Timing retention plus
      back/forward/reload replay hygiene without a provider.
- [x] Wire default-off UI adapters for finalized ALT step continuation, exact
      offer-envelope signing plus v4-shaped idempotent publication, and
      workflow-bound cancel/fill lifecycle-intent recording. Their buttons
      remain unreachable while the independent economic and trusted-transport
      gates are false.
- [x] Remove the legacy direct transaction and message-signing callback APIs.
      Reviewed workflows now reach wallet authority only through the configured
      trusted-signer launch/recovery protocol, and the wallet-transport policy
      exports no callable provider operation.
- [x] Add the dormant signer-side strict ACK and pre-provider gate without
      changing the `/extension-wallet/v1/` paths or `v1` wire version. The
      signer accepts only `CLAIMED` revision 2, sends one `PROMPT_STARTED` with
      `expectedRevision: 2`, and accepts only the exact correlated revision-3
      ACK whose receipt satisfies
      `promptStartedAtMs <= authorizedAtMs < providerExpiresAtMs`. A clean
      import-free bootstrap guard starts before dynamic import, then binds a
      same-document/top-level/no-opener/visible/focused witness before RESUME;
      lifecycle loss, including during chunk loading, permanently invalidates
      it. Local clocks stay monotonic through prompt send, ACK, and immediate
      pre-provider checks; the prompt attempt is latched once, and its opaque
      `WeakMap`-backed RAM permit is burned before synchronous callback entry.
      The main/UI does not request this permit, and no provider/SDK/signing path
      was added.
- [ ] Deploy and review the dedicated Desk signer origin with the exact
      two-document/header policy, establish the live wallet-confirmation UI and
      provider-backed account session, and add its pinned raw-sign wallet
      adapter. Replace or internally bind the generic callback helper to that
      concrete adapter so no `await`, `.then`, import, provider discovery,
      storage, network operation, or user callback can occur between the final
      check and actual provider method; enforce this with an AST policy test and
      real-wallet E2E. Then pass browser visited-history,
      restart/crash/session-restore/BFCache and the remaining
      [ADR A12](adr/A12-trusted-wallet-transport.md) hostile-page plus real
      Chrome/Brave wallet E2E evidence before enabling either immutable flag.
      Preserve extension/signer schema compatibility: a deployed schema change
      requires atomic rollout or a new wire version.
- [ ] Complete and activate the signed maker flow: trusted wallet confirmation,
      durable draft/step discovery after side-panel or browser restart, real
      ALT/approval submission, exact offer signature, ambiguous API recovery,
      expired-transaction rebuild without losing the draft/frozen ALT, and
      end-to-end indexer convergence.
- [ ] Complete and activate the signed accept flow: trusted wallet confirmation,
      real exact-byte simulation/sign/send, finalized reconciliation, and
      restart-safe lifecycle/API convergence.
- [ ] Complete and activate exact-offer and nonce-based cancellation, optional
      approval cleanup, real wallet submission, finalized reconciliation, and
      restart-safe lifecycle/API convergence.
- [ ] Pass a real extension-path browser-wallet/local-validator E2E covering
      create, ALT lifecycle, publish, accept, cancel, failure recovery, and
      indexer convergence. The existing native harness is not this browser E2E.
- [ ] Connect live owned-asset/current-owner ingestion and a bounded open-offer
      expiry, balance, and delegation reconciliation loop to the runtime.
- [ ] Run the native economic regression matrix in CI, including verified
      collection acceptance/rejection and failure inside settlement transfers.

## P1 — verified devnet demo

- [x] Implement a read-only, fail-closed localnet/devnet deployment verifier for
      finalized genesis, upgradeable Program/ProgramData linkage and authority,
      exact config/mint/expected-allowlist layouts, and optional local `.so`/IDL
      correlation. Its output is observation evidence only; it neither deploys
      nor proves deployment history, issuer provenance, wallet settlement, or
      release readiness.
- [x] Preserve complete API/RPC endpoint paths during packaging while limiting
      permissions/CSP to their origins; require Chrome 116+ for sidePanel.open.
- [ ] Deploy and verify the exact program/config/authority/allowlist build on
      devnet; record genesis, ProgramData's loader-reported last-change slot,
      actual deployment transaction/explorer evidence, reproducible artifact
      correlation, retained exhaustive allowlist observation, and whether the
      configured fungible mint is independently verified Circle devnet USDC or
      Test USDC.
- [ ] Run the authenticated real-wallet create/accept/cancel flow against
      devnet with decoded review, simulation, finalized receipts and balance
      deltas, and indexer convergence.
- [ ] Finish WebSocket ingestion, finalized backfill/reconciliation, durable
      cursors, lag handling, and configured RPC-provider failover.
- [ ] Retain Chrome and Brave package-policy/E2E results, manifest and bundle
      scans, reproducible artifact hashes, database migration evidence, and
      secret/dependency checks for the exact candidate build.
- [ ] Complete adapter fixture review and dated read-only smoke checks for every
      supported marketplace route before a shared demo.

## P2 — post-MVP breadth and operations

- [ ] Show marketplace-native Collector Crypt and Phygitals offers as clearly
      labeled external/read-only data without implying Desk settlement,
      custody, or marketplace affiliation.
- [ ] Add advisory valuation/ranking only with source and freshness labels,
      graceful missing data, and no fair-value guarantee.
- [ ] Evaluate additional token capabilities such as pNFT, cNFT, or Token-2022
      only through an explicit capability matrix, new protocol review where
      required, and measured transaction limits.
- [ ] Add production-grade abuse controls, privacy-reviewed telemetry,
      monitoring/SLOs, backup/restore and pause drills, and authority governance.
- [ ] Treat any mainnet proposal as a separate audited readiness decision with
      reconciled authoritative specifications, deployment evidence, and matched
      source/program/package artifacts.
