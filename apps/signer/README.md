# `@desk/signer`

This is a first-party, default-off signer-page scaffold. It is not a deployed
wallet application and does not enable any Desk economic action.

The handoff deliberately uses two full documents:

1. `/extension-wallet/v1/` is an import-free bootstrap. It strictly validates
   the canonical secret fragment, computes
   `SHA-256(UTF-8(capability))`, and sends one callback-form
   `TRUSTED_SIGNER_SECRET_HELLO`. It has no provider or application import. Only
   an exact `TRUSTED_SIGNER_FRAGMENT_REDEEMED` response permits a full-document
   `location.replace` to the resume path.
2. `/extension-wallet/v1/resume/` receives the extension ID and the
   64-character lowercase capability-derived resume digest. That digest is a
   short-lived one-time bearer until it is consumed, not public correlation
   data. The bootstrap synchronously removes it with `replaceState`, verifies
   the exact clean path, and only then dynamically loads the client. The client
   sends one capabilityless `TRUSTED_SIGNER_RESUME`; the capability and claimed
   request arrive in memory only in the validated response. A future provider
   must not load until the runtime has atomically consumed the resume bearer and
   rejects every replay.

The application entry point displays safe metadata in a disabled state. It does
not request prompt authority or send `COMPLETE` or `CANCEL`; discover or invoke
a wallet; write authority to application storage or logs; submit a transaction;
load analytics or third-party code; or register a service worker.

## Dormant pre-provider gate

The protocol path and wire version remain `/extension-wallet/v1/` and `v1`.
After the resume bearer is consumed, the signer accepts only a correlated
`TRUSTED_SIGNER_CLAIMED` response at revision 2. Its dormant prompt requester
sends exactly one `TRUSTED_SIGNER_PROMPT_STARTED` attempt with
`expectedRevision: 2` and accepts only the exact correlated revision-3 ACK. The
ACK carries a strict receipt satisfying
`promptStartedAtMs <= authorizedAtMs < providerExpiresAtMs`.

Before its dynamic application import, the import-free resume bootstrap installs
lifecycle guards and passes a frozen exact-`Document` guard into the client. The
client binds that guard into an identity-only witness before the first
asynchronous `TRUSTED_SIGNER_RESUME`. The same document must remain top-level,
opener-free, visible, focused, at the exact origin and clean path, with null
history state. Blur, hide, freeze, pagehide, or a BFCache restore permanently
invalidates that document, including while the application chunk is loading.
Claim validation, prompt dispatch, ACK receipt, and immediate pre-provider checks
also enforce a monotonic local clock chain and the request/provider deadlines.

A one-shot latch burns the sole prompt attempt before dispatch. A successful
ACK mints an opaque, RAM-only permit whose authority lives in a module-private
`WeakMap`; structural copies, serialization, and replay have no authority. The
permit is irreversibly burned before final document/deadline checks and before
entering a synchronous callback in the same JavaScript stack. `connect` is not
admitted by this economic prompt gate.

This helper proves only synchronous callback entry. It does not prove that an
arbitrary callback immediately invokes the intended wallet method. Before
activation it must be replaced by, or bound inside, a pinned concrete provider
adapter with no `await`, `.then`, dynamic import, provider discovery, storage,
network work, or user callback between the final check and the provider call.
That adapter needs an AST-level policy test and real-wallet E2E evidence. The
current main/UI does not call the prompt requester or permit consumer, and the
repository still contains no wallet provider/SDK or signing implementation.

## Local checks

From the repository root, using the pinned Node 22 and pnpm 9.0.5 toolchain:

```sh
pnpm --filter @desk/signer typecheck
pnpm --filter @desk/signer lint
pnpm --filter @desk/signer test
pnpm --filter @desk/signer test:e2e
```

The Playwright suite loads a test-only MV3 receiver in a disposable Chromium
profile. The receiver validates the first secret-bearing sender but stores only
a boolean and count; it never retains or logs the capability, secret message,
or first-document URL. After the full navigation, Chromium's immutable
`MessageSender.url` and Navigation Timing entry contain the derived resume
bearer but not the raw capability, while `webNavigation.getFrame` reports the
clean current resume URL. The exercised back/forward/reload sequence sends
neither a second secret HELLO nor a second RESUME. This is not yet evidence for
browser restart or every session-restore/BFCache implementation.

The suite intentionally does not request Chrome's `history` permission or query
the browser's visited-history database, because doing so would expose the secret
launch URL to additional fixture code. Proving browser-history retention and
deletion behavior is therefore a separate deployment/browser evidence blocker.

Browser-owned surfaces in the first document, including
`PerformanceNavigationTiming.name` and the immutable message-sender snapshot,
can retain its secret fragment until that document is discarded. For that
reason the first document stays import-free and provider-free and is destroyed
with a cross-path full navigation. Provider activation in that document is
forbidden. Browser restart, crash recovery, and session restoration remain
explicit activation blockers requiring real-browser evidence.

## Deployment remains blocked

`public/_headers` is the machine-readable minimum header policy for both exact
paths. Any chosen host must enforce the same CSP (including
`frame-ancestors 'none'`), `no-store`, `Referrer-Policy: no-referrer`, opener
isolation, and related headers at the HTTP edge; the CSP meta is only
defense-in-depth. A deployment must not redirect either path, log fragments,
add analytics/third-party scripts, add a service worker, or weaken these
headers.

No production or staging signer origin, hosting provider, stable extension ID,
wallet provider/SDK, authenticated wallet-account session, pinned concrete
provider adapter, or signing deployment has been selected or deployed.
`TRUSTED_WALLET_TRANSPORT_AVAILABLE` and `ECONOMIC_ACTIONS_ENABLED` must remain
literal `false`. Activation still requires a fresh security review plus
hostile-page and real Chrome/Brave wallet evidence, including browser
restart/session restore, cancellation, slow-prompt, and exact post-prompt
recovery cases.
