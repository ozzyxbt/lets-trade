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
from one stale snapshot. The eventual extension listener must keep one
coordinator in the MV3 worker and supply an extension-private
`chrome.storage.session` adapter; calling the internal reducers directly is not
a supported integration.

The package deliberately contains no Phantom SDK. Selecting a wallet adapter
requires the production signer domain, deployment policy, provider review, and
real-wallet E2E required by ADR A12.
