# A12: Require a trusted wallet transport outside marketplace page world

- Status: Accepted; dormant workflow/session and signer pre-provider gates implemented, blocks economic activation
- Date: 2026-08-27
- Last updated: 2026-09-04

## Context

Collector Crypt and Phygitals pages, including every object in their JavaScript
`MAIN` world, are untrusted. A one-shot `chrome.scripting.executeScript` call is
short-lived, but it does not authenticate a Wallet Standard or injected Phantom
provider discovered in that world.

A hostile page can register a wallet-shaped proxy. When Desk asks that proxy to
sign reviewed bytes, the proxy can ask the real wallet to sign different bytes,
retain or submit the malicious result itself, and return any value to Desk.
Checking the returned public key, message, transaction bytes, and Ed25519
signature makes Desk reject the proxy's response, but it cannot revoke a
different signature that the proxy already obtained. A misleading real-wallet
prompt is therefore a confused-deputy and signature-exfiltration risk, not merely
an invalid-response risk.

Phantom documents an injected provider for ordinary web applications and an
encrypted deeplink session protocol. Its Browser SDK documentation currently
describes the deeplink provider as mobile-only. Neither fact authenticates an
injected provider supplied through a hostile desktop marketplace page, so the
repository does not infer a safe desktop transport from those interfaces.

## Decision

No production marketplace `MAIN`-world object may receive a Desk wallet command,
including `connect`, `signMessage`, `signTransaction`, or
`signAndSendTransaction`.

The current extension keeps both economic actions and trusted wallet transport
behind immutable fail-closed policy. `TRUSTED_WALLET_TRANSPORT_AVAILABLE` and
`ECONOMIC_ACTIONS_ENABLED` are both literal `false`. Transaction construction,
exact-byte simulation, persisted orchestration, signature verification, send
recovery, and finalized observation may be implemented and tested
independently, but no wallet prompt is reachable.

Economic activation requires a separately reviewed transport with all of these
properties:

- the signing surface runs at an extension-controlled or Desk-controlled exact
  origin that marketplace JavaScript cannot modify, register into, or message as
  a wallet provider;
- the wallet protocol itself authenticates the peer and binds a short-lived
  request capability to the expected Desk origin, account, chain, and operation;
- the extension displays and binds the complete reviewed intent before the
  request, then verifies the exact returned message/transaction and signer;
- the active tab, document, route, mint, program, genesis hash, finalized config,
  ownership/delegates, blockhash, and frozen lookup table are rechecked at the
  appropriate pre-prompt and pre-send boundaries;
- signed bytes are persisted before submission, ambiguous sends poll the expected
  signature, and no retry launches a wallet prompt automatically; this
  extension-private recovery material is strictly schema/size/digest/signer
  bound, forbids every prompt/new send/re-send after the reviewed resource
  expires, and permits only polling/terminalizing an already-attempted exact
  signature until the 24-hour privacy cap; it is purged by
  startup/housekeeping and never synced, logged, or sent to analytics/backend
  as a recovery record, as specified by threat-model E-07;
- hostile-page proxy tests prove that a marketplace page cannot cause any wallet
  provider call, even when it knows every public request field; and
- a real-wallet local/devnet E2E proves the selected transport and user-visible
  review. A test-only injected signer must be absent from production bundles.

A hosted Desk signer origin, an authenticated official protocol that supports the
required desktop/raw-signing semantics, or another independently audited design
may satisfy this decision. The repository now selects the hosted-origin channel
shape below, but does not claim that the transport exists without its deployment
origin, reviewed wallet adapter, and real-wallet evidence.

## Selected channel architecture (fail-closed scaffold)

The candidate desktop design uses a dedicated Desk HTTPS origin and Chrome
external messaging. It does not use `window.postMessage`, a marketplace content
script bridge, an externally reachable extension page, or a transaction in a
URL. The existing `/extension-wallet/v1/` paths and wire protocol version remain
`v1`; the revisions below are state-transition revisions, not a protocol-version
change. Because the transport is still undeployed and dormant, the stricter
message shapes replace the prior schema in lockstep; this is not a
backward-compatible mixed-peer rollout. Any future deployed transition must be
atomic or increment the wire version.

1. A build may name one exact `WXT_PUBLIC_TRUSTED_SIGNER_ORIGIN`. A blank value,
   including every default package, omits `externally_connectable` entirely. A
   configured value must be a separate exact HTTPS origin and produces one
   `externally_connectable.matches` entry. It cannot equal a marketplace, API,
   or RPC origin.
2. The background creates a 256-bit one-shot capability, binds the complete
   request digest, account (except non-authorizing discovery), chain, operation,
   active marketplace `documentId`, target mint, issued time, and expiry, and
   persists that secret only in `chrome.storage.session`. The outer reviewed
   workflow retains only a separately digest-bound, nonsecret lifecycle
   correlation; it never contains the capability or signer-document claim ID.
   The controller pre-creates an inactive blank signer tab, persists issuance
   and launch-attempt state, then navigates that exact tab once. Strict
   persistence and authorization receipts carry a single monotonic clock floor
   from runtime capability issuance through both outer writes and the final
   live proof to the immediate pre-navigation sample. Clock rollback or
   inclusive expiry at any boundary fails closed. Only the public extension ID
   and capability appear in the URL fragment; payload bytes never enter a URL,
   referrer, log, or backend request.
3. The first signer document, exact path `/extension-wallet/v1/`, is an
   import-free and provider-free bootstrap. It validates the byte-exact launch
   URL and sends `TRUSTED_SIGNER_SECRET_HELLO`. Before acknowledging, the
   background verifies Chrome's secret-bearing `sender.url`, exact origin/path,
   top-level `frameId`, active lifecycle, pre-opened tab ID, and nonempty
   `documentId`; derives `SHA-256(UTF-8(capability))`; and durably advances
   `pending` to `fragment_redeemed`. Only an exact persisted
   `TRUSTED_SIGNER_FRAGMENT_REDEEMED` response permits a full-document
   `location.replace` to `/extension-wallet/v1/resume/`. A same-document
   `history.replaceState` is not a sufficient boundary: real Chromium retains
   the original secret URL in browser-owned `MessageSender.url` and
   `PerformanceNavigationTiming.name` snapshots. No provider, application
   module, analytics, or third-party code may load in this first document.
4. The second document receives only the extension ID and the lowercase
   64-character resume digest in its fragment. The digest is still a
   short-lived one-time bearer, not public correlation data. The import-free
   bootstrap synchronously removes the fragment with `history.replaceState` and
   verifies the exact clean resume path before any dynamic import. Only then
   does the dynamically loaded signer client send one capabilityless
   `TRUSTED_SIGNER_RESUME`. The background accepts it only from the same
   reserved tab, a different exact top-level document, and the sole
   valid `fragment_redeemed` record with that digest. The atomic
   `fragment_redeemed` to `claimed` transition consumes the bearer once, returns
   the capability and complete bound request in memory as revision 2, and
   rejects every later resume replay, including replay by the same document. Chromium may
   retain the resume-bearing launch URL in the second document's immutable
   sender and Navigation Timing snapshots, so provider activation is forbidden
   until the claim response is validated. Provider-time browser proof uses
   `webNavigation` to require the exact current URL to be the clean resume path.
5. The signer must receive an acknowledged, revisioned `prompt_started`
   transition before invoking a wallet. The request carries
   `expectedRevision: 2`; only the exact correlated revision-3 ACK is accepted.
   Its strict authorization receipt must satisfy
   `promptStartedAtMs <= authorizedAtMs < providerExpiresAtMs`. After that
   transition, reload, worker
   restart, response loss, timeout, or any duplicate message can never produce
   another prompt. A completion must echo the capability, claim, request ID, and
   full request digest from the same signer document. Its strict parsed result
   remains in the bounded session record until exact downstream handoff, so a
   worker crash cannot make a consumed capability lose the signed bytes. Request
   expiry forbids every new claim or prompt, and each request deadline is capped
   by the authenticated wallet-session expiry. The exact prelaunch verification
   time is persisted, so neither request issuance nor any later authorization
   clock may move behind it. A prompt started before that
   deadline may persist only its same-claim result until the earlier of the exact
   reviewed resource expiry and the 24-hour privacy cap; this covers a slow
   wallet prompt or sleeping MV3 worker without authorizing a second prompt. An
   already completed result has the same recovery bound. Recovery itself never
   authorizes a provider call or send; downstream post-prompt validators still
   reject an expired resource or blockhash.
   `prompt_started` evidence is not purged at request expiry, and a late
   same-claim completion or user rejection remains recordable. Transaction and
   message workflows recover completion or cancellation by explicit pull; they
   never receive a pushed result or automatically launch another prompt. A
   session-missing ambiguous launch requires explicit abandonment and a fresh
   review before any new capability can be created.
6. Wallet discovery is non-authorizing. The returned address must complete the
   existing short-lived Desk confirmation challenge before it can become an
   expected account. Every message or transaction signing request is then bound
   to that exact address. Returned bytes and Ed25519 signatures remain subject
   to the existing pre-prompt, post-prompt, and pre-send validation.

`@desk/wallet-transport` implements strict protocol schemas, separate launch and
resume sender normalization, canonical payload/request/resume digests, semantic
validation of persisted phase histories, and the one-shot state transitions.
Its exported coordinator serializes each capability's complete
read-transition-write sequence and acknowledges only after persistence; race
and replay tests prove concurrent redemption, resume, or prompt-start messages
cannot obtain duplicate authority. It deliberately contains no provider
invocation. The extension supplies a revisioned `chrome.storage.session`
adapter and an exact-sender `onMessageExternal` router only when the build names
the trusted origin. Blank default builds register no listener and omit
`externally_connectable`. The configured router can transition only
capabilities issued internally by an exact reviewed transaction or message
workflow; external messages cannot issue, recover, hand off, prompt a provider,
send, or change an activation flag.

The extension also contains a proof-of-control session-state substrate. It
signs a canonical transcript over the expected account, isolated
signer origin, exact marketplace and side-panel documents, route, mint, chain,
nonce and bounded session expiry. A dedicated trusted-context-only session
store retains pending/active/terminal state for at most 15 minutes; active state
is accepted only after a durable one-shot Ed25519 transition and its proof is
re-verified after MV3 worker recreation. An active proof can then transition
once to revision-2 `use_claimed` for one exact economic signer request. The
irreversible record binds request correlation, operation/payload, account,
marketplace and signer documents, and both request/session expiry while storing
only hashes of raw capability and claim secrets. Revisioned
claim/revoke/supersede, hostile storage, ambiguous writes, cross-instance races,
clock rollback and inclusive expiry are unit-tested. This is not a live wallet
session: configured background builds install its restricted store/coordinator,
but there is no runtime creation or wallet-confirmation path, and neither its
prelaunch snapshot nor a durable claim can authorize a provider call on its
own. A provider-free helper accepts one exact revision-1
prelaunch snapshot plus the request, raw claim ID, signer document, reserved tab,
and transition time projected from the runtime's validated live capability
snapshot. It delegates directly to the atomic use claim, so capability and claim
secrets remain transient and only their hashes are persisted. The helper is
installed only at the configured provider-time hook; an outer workflow check,
final browser proof, and the capability coordinator's exact post-authorizer CAS
are still required.

The extension-side handoff controller and both reviewed workflow types now
implement and unit-test session-only issuance, nonsecret outer correlation,
pull-only completion/cancellation recovery, and explicit abandonment of an
unresolved launch. A completed result passes the existing cryptographic,
semantic, and live-state gates before the outer workflow atomically persists
the signed result with a `consumed_pending_ack` receipt; cancellation similarly
persists `cancelled_pending_ack`. Only then does the controller exact-ACK and
delete the matching session record, so a worker crash can retry cleanup without
another prompt or losing a durably accepted result. These paths are dormant
because both immutable activation flags remain false. Version-4 transaction and
message records now retain only a digest-bound nonsecret reference to the exact
prelaunch session and reconstruct the full snapshot from their already-bound
account/page/document fields after worker suspension. The repository still has
no deployed signer origin, live provider-established wallet session, runtime
confirmation/creation path, wallet adapter, provider invocation, or real-wallet
evidence.

The dormant configured runtime also installs a serialized provider-time
`PROMPT_STARTED` authorizer. It resolves one exact launched outer workflow,
reconstructs the complete request, re-runs current semantic/domain/action,
ownership, and ALT checks, exact-CASes the workflow, then uses configured-only
`webNavigation` access to prove the original inactive marketplace document still
exists and the exact claimed resume document is the active visible top-level tab
at the clean `/extension-wallet/v1/resume/` URL. The capability queue is
released while the workflow lock is held and exact-CASed again afterward,
avoiding lock inversion with pull recovery. A fresh inclusive request-expiry
check runs before persistence/ACK. The runtime projection now includes the
validated capability snapshot's exact claim ID so the dormant helper can create
the request-bound session receipt without another capability read or TOCTOU.
At provider time the outer workflow now exact-CASes before and after the helper
irreversibly burns the referenced active session, then proves browser state and
inclusive request/session expiry immediately before the capability commit. A
single-use callback keeps the outer workflow lock held while the capability is
exact-CASed and durably moved to `prompt_started`; the browser proof runs again
after that write and returns its timestamp as the acknowledgement clock's lower
bound; the coordinator samples the ACK clock after the authorizer returns.
Concurrent completion/cancellation is rejected while prompt-start authorization
remains active. The session burn exposes a fresh post-write clock floor; browser
authorization, capability persistence, and ACK must remain monotonic from that
floor and precede both expiries. A failed or ambiguous write stays burned and
never permits a second prompt. The reviewed-message first write also includes
its prompt claim instead of exposing a crash-strandable empty record. The hook
still cannot authenticate a live wallet account because no confirmation creation
path or provider adapter exists, and both activation flags remain false.

The signer client now has the matching dormant local gate. Before dynamic import,
the import-free resume bootstrap installs lifecycle guards and passes a frozen
exact-`Document` guard to the client. Before its first asynchronous
`TRUSTED_SIGNER_RESUME`, the client binds that guard into an identity-only
witness. Prompt dispatch, ACK receipt, and immediate pre-provider entry require
that same top-level, opener-free, visible, focused document and a monotonic local
clock chain within both request and receipt deadlines; blur, hide, freeze,
pagehide, and BFCache restoration invalidate the witness, including while the
application chunk loads. A one-shot latch burns the prompt attempt before
dispatch. A valid ACK mints only an opaque RAM authority backed by a
module-private `WeakMap`, and the permit is burned before final checks and
synchronous callback entry. The main/UI does not request this authority, so the
path remains unreachable.

The generic helper guarantees only that callback entry occurs in the same
JavaScript stack after the final check; it cannot prove that an arbitrary
callback immediately calls the intended provider method. Before activation it
must be replaced by, or internally bound to, a pinned concrete adapter with no
`await`, `.then`, import, provider discovery, storage, network operation, or user
callback between the final check and provider invocation. An AST-level policy
test and real-wallet E2E must enforce that invariant. No provider, SDK, signing,
or deployment is added by this gate.

The capability store is explicitly restricted to Chrome trusted extension
contexts. It supports worker-suspension recovery, not browser-restart recovery:
Chrome clears session storage on browser restart, extension reload/update, or
disable. Every operation enforces logical expiry, while startup and
opportunistic housekeeping remove malformed or expired records. A completion
record is deleted only after a downstream workflow has persisted the exact,
cryptographically validated result; schema/equality checks at the transport
layer are not signature authentication.

A focused real-Chromium persistent-context test exercises the inert scaffold
with a test-only MV3 receiver. It proves one secret HELLO, one resume, the clean
current resume URL, no capability in DOM/web storage/console/server requests,
and no second message after back, forward, or reload. It also records the
browser-owned sender/Navigation Timing retention described above. This is
fragment-hygiene evidence only: it does not cover a wallet, provider, Chrome or
Brave release package, browser restart, visited-history database, or every
session-restore/BFCache implementation.

### Wallet adapter constraint

Phantom's hosted/embedded Browser SDK path is domain-bound, but its documented
embedded-wallet interface does not support raw `signTransaction`; it supports
`signAndSendTransaction` instead. That would bypass Desk's invariant that exact
signed bytes are authenticated and persisted before the first send attempt, so
it is not an acceptable substitution.

The remaining candidate is Phantom's raw-signing injected provider on the
dedicated Desk origin, never on a marketplace origin. Accepting it requires a
pinned SDK/provider review, proof of the exact origin shown in the wallet,
confirmation-challenge evidence for the selected key, hostile-marketplace tests,
and real Chrome/Brave wallet E2E. The injected adapter is intentionally absent
until those items and the deployment controls below exist.

### Inputs still required before implementation can be activated

The legacy direct transaction and message-signing callbacks have been removed.
The reviewed workflow APIs now only launch, recover, or explicitly abandon the
configured trusted-signer handoff, and the wallet-transport policy exposes no
callable provider transport. A shape-valid prelaunch snapshot is never provider
authority.

- choose and control a dedicated production HTTPS signer origin, including DNS,
  certificate, deployment ownership, and a staging origin;
- deploy and independently review the existing minimal first-party-only signer
  scaffold with a `frame-ancestors 'none'` policy, no service worker, analytics,
  third-party script, or request logging, a restrictive CSP,
  `Referrer-Policy: no-referrer`, and opener isolation;
- pin and review the exact Phantom Browser SDK/provider path and any Phantom
  Portal origin/app registration required by that version;
- retain and independently review the provider-time `PROMPT_STARTED` hook that
  re-reads the live outer marketplace tab/document, route/domain, reviewed
  action and finalized state, then proves the exact clean resume document
  remains the active visible top-level tab on both sides of the capability
  commit. Activation still requires binding this hook to the future
  authenticated wallet-account session and deployed adapter;
- retain the implemented signer-side exact revision/correlation/receipt,
  same-document/lifecycle, and request/provider-deadline checks at prompt
  dispatch, ACK receipt, and immediate pre-provider entry; replace or bind the
  generic synchronous callback helper to the pinned concrete provider method,
  with no asynchronous/import/discovery/storage/network/user-callback gap, and
  enforce that invariant with an AST test and real-wallet E2E;
- retain the two-document bootstrap boundary: the first secret-bearing document
  must remain import-free and provider-free, redemption must be durably
  acknowledged before cross-document replacement, the second document must
  synchronously scrub its one-time resume bearer before imports, and every
  resume replay must fail before any future provider load;
- extend the focused real-Chromium back/forward/reload evidence to browser
  restart, crash/session restore, visited-history retention/deletion, BFCache
  variants, and real Chrome and Brave packages. Browser-owned URL snapshots are
  an acknowledged retention surface, not evidence that `replaceState` erases a
  secret;
- retain malicious marketplace, signer navigation/reload, worker restart,
  replay, timeout, payload substitution, wrong account/chain, user rejection,
  and real Chrome and Brave wallet/local-validator or devnet evidence; and
- perform a new security review before `TRUSTED_WALLET_TRANSPORT_AVAILABLE` or
  `ECONOMIC_ACTIONS_ENABLED` can change.

## Consequences

- Post-return signature verification remains mandatory but is not treated as a
  complete wallet-channel security boundary.
- The route watcher may remain in page world because it emits advisory navigation
  signals only. It cannot expose wallet methods or authorize economic state.
- Composer, offer review, ALT lifecycle, simulation, and recovery UI may be
  exercised read-only while sign, send, offer publication, and signed lifecycle
  writes remain unavailable.
- Enabling a boolean or restoring a page-world callback is not an acceptable
  implementation of this decision; it requires a new security review, updated
  threat model, malicious-page regression tests, and real-wallet evidence.
- Devnet or mainnet release claims remain blocked until the trusted transport and
  all other economic gates are complete.

## References

- [Phantom Browser SDK](https://docs.phantom.com/sdks/browser-sdk)
- [Phantom allowed origins](https://docs.phantom.com/phantom-portal/configure-urls)
- [Phantom Browser SDK transaction limitations](https://docs.phantom.com/sdks/browser-sdk/sign-and-send-transaction)
- [Phantom encrypted deeplink transport](https://docs.phantom.com/phantom-deeplinks/encryption)
- [Phantom deeplink `signTransaction`](https://docs.phantom.com/phantom-deeplinks/provider-methods/signtransaction)
