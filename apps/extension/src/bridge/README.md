# Wallet boundary: production-disabled on marketplace pages

Desk Swap intentionally has no persistent page wallet bridge. The former
one-shot Wallet Standard implementation was deleted from production source;
the hostile-proxy behavior remains only as a test model.

## Blocking confused-deputy threat

The marketplace owns `MAIN` world and can register a fake wallet named
`Phantom`. Post-verifying returned bytes does not solve this: the fake feature
can receive Desk's reviewed payload, call the real Phantom provider with a
different attacker payload, retain the user-approved signature, and return
garbage to Desk. Desk rejects the returned garbage, but the hostile page may
already possess and submit the malicious signature.

This applies to `connect`, `signMessage`, and `signTransaction`: a fake method
can trigger any different real-wallet prompt. Provider name, discovery,
`window.solana`, Wallet Standard registration, account candidates, and connect
results are never authentication or authorization boundaries.

`wallet-transport-policy.ts` therefore keeps every marketplace `MAIN`-world
wallet method unreachable. `economicActionsEnabled` also remains literal
`false`. Unit tests prove all three operations stop before the underlying
provider callback and separately model the hostile proxy/exfiltration attack.
The independent `TRUSTED_WALLET_TRANSPORT_AVAILABLE` and
`ECONOMIC_ACTIONS_ENABLED` constants are both immutable literal `false` in the
background integration.

`trusted-signer-origin.ts` is a configuration seam, not a wallet adapter. A
blank value keeps `externally_connectable` absent. A configured value must be one
separate exact HTTPS origin and adds only that match. Configured builds install a
strict, inert external-message router backed by extension-private
`chrome.storage.session`; default builds register no external listener. The
router can claim an already-issued capability, durably acknowledge one prompt
start, and retain an unverified completion for downstream recovery. It cannot
issue a capability through external messages, discover or invoke a provider,
validate a wallet signature, send a transaction, or enable an economic flag.
Shared request/capability schemas and one-shot transitions live in
`@desk/wallet-transport` for the hosted signer design described by ADR A12.

Session records are restricted to Chrome `TRUSTED_CONTEXTS`, validated as
hostile input on every read, and bounded by inclusive request/recovery expiry.
They survive an MV3 worker suspension, but Chrome clears `storage.session` on a
browser restart, extension reload/update, or disable. A completion ACK means
only that exact transport bytes were durably received. The existing
extension-world cryptographic, semantic, page, chain, and workflow validators
must accept and persist those bytes before the downstream-only handoff may
remove the session record.

The dormant extension-side controller now issues capabilities internally from
an exact reviewed transaction or message workflow. The 256-bit capability is
present only in session storage and the exact signer URL fragment; the later
signer-document claim remains only in session storage. The outer local workflow
persists only separately digest-bound, nonsecret lifecycle correlation. Results
are pull-only: a second explicit user action recovers completion or cancellation,
and no retry automatically prompts.
After the existing cryptographic, semantic, and live-state checks accept a
completion, the workflow atomically persists the signed result with a
`consumed_pending_ack` receipt before exact session ACK/deletion. Cancellation
uses the corresponding `cancelled_pending_ack` receipt. This makes ACK cleanup
crash-retryable. An unresolved session-missing launch can only be explicitly
abandoned and freshly reviewed; it cannot silently re-prompt.

This integration remains unusable for economic signing. The runtime now blocks
`PROMPT_STARTED` on a serialized provider-time authorizer that reconstructs the
exact outer workflow, rechecks its semantic/domain/action/ownership/ALT state,
and finally proves the exact inactive marketplace document still exists while
the exact signer document is the active visible top-level tab. Configured builds
add `webNavigation` only for this browser-owned document proof; blank builds do
not. The hook is still dormant: there is no deployed signer application or
domain, authenticated wallet session, wallet adapter, or provider invocation,
and the wallet-session assertion deliberately rejects. No adapter may call a
provider, and neither immutable flag may change, until those remaining controls
and real Chrome/Brave wallet E2E exist.

## Required replacement before enablement

Economic prompts may be enabled only after an audited transport provides all of
the following:

- execution from an extension-controlled page or another exact trusted Desk
  signer origin that the marketplace cannot script, wrap, or navigate;
- an authenticated official Phantom protocol/endpoint, rather than provider
  name or page registration;
- exact request/response correlation and a user-visible full public-key/domain
  confirmation in trusted UI;
- retain and independently review the provider-time `PROMPT_STARTED` hook that
  re-authenticates the live outer marketplace tab/document, route/domain, and
  reviewed action before invoking the wallet adapter, then confirms the exact
  signer tab/document is still the active visible top-level tab as its final
  pre-ACK check;
- signer startup that reads the one-shot capability only from `location.hash`,
  immediately removes the fragment with `history.replaceState` before loading
  provider or third-party code, and emits no analytics/error/referrer copy;
- exact reviewed message/transaction bytes delivered directly to that trusted
  endpoint, with no marketplace intermediary;
- extension-world revalidation of message bytes, compiled transaction message,
  expected Ed25519 signature, program, genesis hash, on-chain ProtocolConfig,
  page/session binding, blockhash, finalized ownership, and frozen ALT both
  before and after the prompt;
- adversarial tests showing a hostile marketplace cannot cause any underlying
  wallet call, substitute payloads, observe signatures, or submit signed bytes.
- real Chrome and Brave browser-wallet E2E that exercises the deployed signer,
  authenticated wallet session, raw-sign adapter, cancellation, crash recovery,
  exact downstream handoff, and back/forward/history/session-restore attempts
  that must not resurrect a usable capability.

An official deep link is acceptable only if its protocol authenticates the
wallet endpoint and binds the exact payload/response; merely opening a URL from
the hostile page is not enough.

## Fail-closed execution substrate

The extension can persist and validate reviewed workflows without prompting a
wallet. Records are versioned, TTL-bounded, full-command-digested, revisioned,
and parsed as hostile input. Per-workflow serialization prevents competing
simulation, prompt, or send transitions. Signed bytes are persisted before
send; after any actual or ambiguous send invocation, P0 only polls the exact
signature and never resends. Interrupted prompts require an explicit user acknowledgement
that only clears the claim and never automatically prompts again. Signed
transaction recovery/terminal records and reviewed-message signature records
forbid prompts and new/repeated sends at the reviewed resource expiry; only an
already-attempted exact signature may be observed without another side effect
until the 24-hour privacy cap. Records are then rejected and purged from
extension-local storage on the next successful background startup.

Prompt, simulation, and any path capable of a new send are bound to Chrome's
trusted `documentId`; the route-watcher channel is not used as document
identity, so an MV3 worker restart does not invalidate the unchanged document.
A real reload changes `documentId` and forbids another prompt/send. Recovery of
an already-attempted signature is deliberately side-effect-free and may cross a
same-route reload or browser-restored tab ID after rechecking the exact active
origin, route, mint, and chain. Signature absence after blockhash expiry is
terminal only after finalized blockhash invalidity and a later, context-ordered
status absence observation; processed/confirmed errors remain provisional.

The intended create ordering is: exact ALT lifecycle observed frozen and active
at finalized commitment, create approvals finalized, exact offer envelope
signed, then API publish. Offer signing is bound to those persisted workflows.
Cancel/attempt API intents are bound to their workflow signature and state.
Missing ALT create state after its recent slot ages out requires a fresh plan,
table address, and review; existing tables reconcile the immutable plan.

The current native-local P0 candidate cap is two give NFTs. This is disposable
native-local evidence only, not devnet, production, or deployment-safety
evidence. API config and finalized on-chain ProtocolConfig must match at an
integer value from one through two; an admin-lowered value of one remains valid
and a larger advertised value fails closed.

The live extension boundary also requires the configured executable program to
be owned by the upgradeable BPF loader. ProgramData/upgrade-authority provenance
is still explicit deployment evidence required before activation; the current
flags remain disabled.
