# `@desk/wallet-transport`

Fail-closed protocol primitives for a future Desk-controlled wallet signer
origin. This package does not discover or invoke a wallet and does not enable
economic actions.

The intended channel is a dedicated HTTPS page communicating with the Desk
extension through Chrome external messaging. Every production build must name
one exact signer origin in `externally_connectable.matches`; the default build
names none. The background worker must additionally verify the exact sender
origin, signer path, top-level frame, pre-opened tab, and Chrome `documentId`.

The URL fragment contains only an unguessable 256-bit capability and the public
extension ID. Exact message or transaction bytes never enter a URL. A signer
document claims a capability once, then must persist a `prompt_started`
transition before calling a provider. A claimed or prompt-started capability can
never create a second prompt. The extension remains responsible for exact-byte,
signature, account, chain, page, program, finalized-state, and recovery checks.
The strict parsed completion result remains in the short-lived session record so
an MV3 worker restart cannot lose signed bytes between receipt and the existing
downstream workflow store; an exact same-result completion is idempotent and any
different duplicate is rejected.

Protocol paths and wire version remain `v1`; capability revisions are separate.
The signer receives `CLAIMED` revision 2, sends `PROMPT_STARTED` with
`expectedRevision: 2`, and may accept only a correlated revision-3 ACK carrying
`promptStartedAtMs <= authorizedAtMs < providerExpiresAtMs`.
This is a pre-deployment schema replacement, not backward compatibility within
wire `v1`: old and new peers reject each other fail-closed. Any future deployed
mixed-version rollout must be atomic or use a new wire version.

The two-minute request expiry authorizes only claim and prompt start. A prompt
started before that deadline may persist its same-claim result until the separate
digest-bound recovery expiry, so a slow wallet or sleeping MV3 worker does not
discard already-approved bytes. The caller must set that recovery expiry to the
earlier of the exact reviewed resource expiry and the 24-hour privacy cap.
Recovery never authorizes a provider call or send, and cleanup retains
prompt-started/completed records only until the inclusive recovery boundary.
A prompt-started record is never purged at the shorter request deadline; late
same-claim completion or user rejection remains recordable. A new capability
still requires the outer reviewed message/transaction workflow's explicit
interrupted-prompt acknowledgement, so transport housekeeping is not authority
to re-prompt.

`TrustedSignerCapabilityCoordinator` is the package's only exported mutation
API. It serializes every read-transition-write sequence per capability and does
not acknowledge a transition until the next record is stored. This prevents two
concurrent external-message handlers from claiming or starting the same prompt
from one stale snapshot. The configured-build extension listener keeps one
coordinator in the MV3 worker and supplies an extension-private
`chrome.storage.session` adapter plus its immutable signer-origin/extension-ID
binding; calling the internal reducers directly is not a supported integration.
Every hostile storage read is schema parsed and has its payload and complete
request digest recomputed against that configured binding. This integrity check
does not reapply the short request TTL to a prompt that already started or to a
completed result before its recovery expiry.

The coordinator's `authorizePromptStart` constructor callback receives the
validated `{ current, next }` records; `markPromptStarted` fails closed when the
callback is absent. A per-capability reservation admits only one authorization
attempt. The coordinator snapshots the claimed record under its capability
queue, releases that queue while the callback takes the outer workflow's serial
lock, then re-enters the capability queue and requires an exact unchanged
snapshot before persisting. This avoids a capability/workflow lock inversion
with recovery while preserving one transition. Failures before the commit leave
the durable record claimed. Once the callback commits revision 3, any later
receipt, clock, or response failure intentionally leaves that durable
`prompt_started` burn in place and emits no ACK. A successful callback must
return a strict receipt binding the persisted prompt time, post-commit browser
authorization time, and exact provider expiry. A second concurrent attempt is
rejected without another authorization call; a retry is possible only when the
first attempt failed before committing. The configured runtime installs the
fail-closed live-page, reviewed-action, and signer-document authorizer even
though provider access remains disabled.

The adapter's `list()` returns logical namespace suffixes, including malformed
ones, so `listStored()` and `purgeMalformedOrExpired()` can inspect and remove
bad, mismatched, and inclusively expired records without trusting storage.
`acknowledgeCompletedHandoff()` removes a completed record only after an exact
result match and a successful persistence removal. It is a downstream deletion
acknowledgement only: the extension must first finish every workflow-specific
exact-byte, cryptographic, signer, chain, and consumption check. It is not an
external-message transition and its equality check is not authentication.

The package deliberately contains no Phantom SDK. Selecting a wallet adapter
requires the production signer domain, deployment policy, provider review, and
real-wallet E2E required by ADR A12.
