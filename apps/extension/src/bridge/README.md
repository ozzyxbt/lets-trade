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
router can durably redeem an already-issued secret fragment, consume one derived
resume bearer into one clean-document claim, acknowledge one prompt start, and
retain an unverified completion for downstream recovery. It cannot issue a
capability through external messages, discover or invoke a provider, validate a
wallet signature, send a transaction, or enable an economic flag. Shared
request/capability schemas, persisted-state semantic validation, and one-shot
transitions live in `@desk/wallet-transport` for the hosted signer design
described by ADR A12.

Session records are restricted to Chrome `TRUSTED_CONTEXTS`, validated as
hostile input on every read, and bounded by inclusive request/recovery expiry.
They retain the capability, its derived resume digest, and exact launch/resume
document bindings; the resume digest is a confidential one-time bearer until
the atomic claim consumes it. They survive an MV3 worker suspension, but Chrome
clears `storage.session` on a browser restart, extension reload/update, or
disable. A completion ACK means only that exact transport bytes were durably
received. The existing
extension-world cryptographic, semantic, page, chain, and workflow validators
must accept and persist those bytes before the downstream-only handoff may
remove the session record.

## Two-document signer bootstrap

The repository now contains an inert, undeployed signer scaffold with two exact
documents:

1. `/extension-wallet/v1/` is an import-free and provider-free launch
   bootstrap. It validates the byte-exact secret fragment, computes
   `SHA-256(UTF-8(capability))`, and sends
   `TRUSTED_SIGNER_SECRET_HELLO`. The runtime validates Chrome's exact
   secret-bearing sender URL and reserved tab/document, then durably advances
   `pending` to `fragment_redeemed`. Only its exact revisioned ACK permits a
   full-document `location.replace` to the resume path.
2. `/extension-wallet/v1/resume/` receives the extension ID plus the derived
   digest. The digest is still a short-lived bearer. Its import-free bootstrap
   synchronously captures and scrubs the fragment, verifies the exact clean
   path, and only then dynamically loads the client. A capabilityless
   `TRUSTED_SIGNER_RESUME` atomically consumes the sole matching
   `fragment_redeemed` record from a different document. The response releases
   the capability and bound request only in memory. Every resume replay,
   including one from the same document, is rejected.

Real Chromium demonstrates why this document split is required. Even after
`history.replaceState`, browser-owned `MessageSender.url` and
`PerformanceNavigationTiming.name` snapshots can retain the document's launch
URL. The first document can therefore never load a provider, application
module, analytics, or third-party code. The second document's resume digest is
also confidential until its atomic claim; a future provider remains forbidden
until that claim response is validated. Provider-time `webNavigation` proof
uses the exact clean current resume URL, not the immutable secret-bearing sender
snapshot.

The focused real-Chromium test proves one HELLO, one resume, clean current URL,
no capability in DOM/web storage/console/server requests, and no replay after
back, forward, or reload. It intentionally does not prove browser restart,
visited-history database deletion, every session-restore/BFCache behavior, or a
real wallet/provider flow.

The dormant extension-side controller now issues capabilities internally from
an exact reviewed transaction or message workflow. The 256-bit capability,
derived resume bearer, and signer-document claim may be persisted only in
trusted-context session storage. The capability and resume bearer separately
appear in their two exact URL fragments; capability and claim also cross
transient validated response memory. The outer local workflow persists only
separately digest-bound, nonsecret lifecycle correlation. Results are pull-only:
a second explicit user action recovers completion or cancellation, and no retry
automatically prompts. Before the first signer navigation, strict timestamp
receipts carry one monotonic floor through runtime capability persistence,
outer issuance persistence, the durable launch-attempt marker, final live
authorization, and the immediate pre-navigation clock. Rollback or inclusive
expiry at any boundary suppresses navigation; a persisted launch marker remains
an intentional ambiguity burn.
After the existing cryptographic, semantic, and live-state checks accept a
completion, the workflow atomically persists the signed result with a
`consumed_pending_ack` receipt before exact session ACK/deletion. Cancellation
uses the corresponding `cancelled_pending_ack` receipt. This makes ACK cleanup
crash-retryable. An unresolved session-missing launch can only be explicitly
abandoned and freshly reviewed; it cannot silently re-prompt.

A separate dormant proof-of-control session core now canonicalizes a bounded
address/context challenge and models session-only `pending`, `active`,
`use_claimed`, `revoked`, and `superseded` state. An active proof can be
irreversibly claimed for one exact economic signer request before any future
provider call. The durable claim binds the request digest and ID, operation,
payload digest, account, route/mint/chain, marketplace and signer documents,
and inclusive request/session expiry; it retains only hashes of the raw
capability and claim secrets. The core re-verifies the Ed25519 proof and claim
digest after an MV3 worker recreation, rejects replay and exact-boundary
expiry, and keeps its 15-minute-maximum record in a dedicated
`TRUSTED_CONTEXTS` storage namespace. A claimed record continues to occupy its
document scope and cannot be revoked or replaced before expiry. Configured
background builds now install the restricted store and coordinator, but expose
no runtime session-creation command or provider. Its prelaunch snapshot remains
non-authorizing. A provider-free correlation
helper can now consume that exact revision-1 snapshot using the request, raw
claim ID, signer document, reserved signer tab, and transition time projected
from the runtime's validated claimed-to-prompt-started capability snapshot. It
delegates directly to the atomic durable claim and never reads or invokes a
provider. Version-4 transaction and reviewed-message prompt claims persist only
its minimum nonsecret reference, including the exact prelaunch verification
time. A new signer request cannot predate that check or outlive the wallet
session; terminal pull recovery keeps the longer reviewed-workflow deadline
because it cannot open a provider prompt. At provider time the configured
background exact-CASes the outer workflow, invokes the irreversible claim,
exact-CASes again, and performs a browser/session-expiry proof immediately
before the capability commit. Without releasing that outer workflow lock, a
single-use commit callback exact-CASes and persists `prompt_started`; a second
browser/session proof then detects navigation or focus changes during that
write. Its timestamp becomes the acknowledgement clock's lower bound. The
coordinator rejects concurrent completion/cancellation while this prompt-start
authorization is active and samples the clock again after the authorizer
returns. The session burn returns a fresh post-write clock floor,
and every later browser, capability-persistence, and ACK observation must remain
monotonic and strictly before both request and session expiry. Even a successful
claim receipt is not authority until both browser proofs and the exact transport
CAS also succeed. A first reviewed-message launch likewise persists its prompt
claim in the initial storage write, so a worker interruption cannot strand an
empty deterministic-ID record between creation and claiming.

This integration remains unusable for economic signing. The runtime now blocks
`PROMPT_STARTED` on a serialized provider-time authorizer that reconstructs the
exact outer workflow, rechecks its semantic/domain/action/ownership/ALT state,
and finally proves the exact inactive marketplace document still exists while
the exact claimed resume document is the active visible top-level tab at the
clean `/extension-wallet/v1/resume/` URL. Configured builds add `webNavigation`
only for this browser-owned document proof; blank builds do not. The hook is
still dormant: the local scaffold is not deployed, and there is no production
signer domain, live provider-established wallet session or confirmation path,
wallet adapter, or provider invocation. No adapter may call a provider, and
neither immutable flag may change, until those remaining controls and real
Chrome/Brave wallet E2E exist. The older direct callback seams are not wired by
the configured trusted-signer path, but a legacy transaction callback remains
wired as the no-signer fallback. It is unreachable while the immutable economic
flag is false and the current transport is provider-free; it must be removed or
made equivalently provider-time-authorized before activation rather than treated
as authority from a shape-valid session snapshot.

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
  clean resume document is still the active visible top-level tab both before
  and after the irreversible capability commit;
- require the future signer client to validate the exact prompt-start ACK,
  current clean document, and request/session deadline immediately on receipt
  and again immediately before it invokes the provider;
- retain the two-document bootstrap exactly: the first secret-bearing document
  stays import-free/provider-free until a durable redemption ACK permits a
  full-document replacement; the second document synchronously scrubs the
  derived one-time resume bearer before imports; and no provider loads before
  one successful, non-replayable resume claim;
- exact reviewed message/transaction bytes delivered directly to that trusted
  endpoint, with no marketplace intermediary;
- extension-world revalidation of message bytes, compiled transaction message,
  expected Ed25519 signature, program, genesis hash, on-chain ProtocolConfig,
  page/session binding, blockhash, finalized ownership, and frozen ALT both
  before and after the prompt;
- adversarial tests showing a hostile marketplace cannot cause any underlying
  wallet call, substitute payloads, observe signatures, or submit signed bytes;
- real Chrome and Brave browser-wallet E2E that exercises the deployed signer,
  authenticated wallet session, raw-sign adapter, cancellation, crash recovery,
  exact downstream handoff, and back/forward/visited-history/browser-restart/
  session-restore/BFCache attempts that must not resurrect usable authority.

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
