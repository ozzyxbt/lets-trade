# A12: Require a trusted wallet transport outside marketplace page world

- Status: Accepted; blocks economic activation
- Date: 2026-08-26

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
behind immutable fail-closed policy. Transaction construction, exact-byte
simulation, persisted orchestration, signature verification, send recovery, and
finalized observation may be implemented and tested independently, but no
marketplace wallet prompt is reachable.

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
may satisfy this decision. This ADR does not select or invent one without its
deployment origin, credentials, and real-wallet evidence.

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
- [Phantom encrypted deeplink transport](https://docs.phantom.com/phantom-deeplinks/encryption)
- [Phantom deeplink `signTransaction`](https://docs.phantom.com/phantom-deeplinks/provider-methods/signtransaction)
