# Desk API v1 lifecycle contract

The public read surface is rate-limited and consists of exact-address/mint queries:

- `GET /v1/inbox?address=<pubkey>&cursor=...`
- `GET /v1/assets?owner=<pubkey>&allowlisted=true&cursor=...`
- `GET /v1/assets/preferences?address=<pubkey>`

The lifecycle write surface accepts no cookie/session authority. Each body contains a wallet
address, cluster genesis hash, program id, resource id, action fields, canonical Unix timestamps,
a UUID v4 nonce, and a base58 Ed25519 signature:

- `POST /v1/offers/:offerHash/cancel-observation` — maker only.
- `POST /v1/offers/:offerHash/attempts` — before settlement, the indexed current target owner; after
  settlement, only the taker proven by the exact finalized, program-verified fill event and
  transaction signature. A private offer always requires its named taker.
- `PUT /v1/assets/:mint/preferences` — indexed current asset owner only.

Wallets sign UTF-8 bytes produced by `encodeSignedIntent` from `@desk/api-client`. The encoding is
`DESK_SIGNED_INTENT`, a NUL delimiter, then JSON for a fixed action-specific tuple. The tuple starts
with version, action, chain, genesis hash, program id, and signer. Golden tests in both the server
and client pin the exact layout. Intents must have a positive lifetime of no more than 300 seconds;
the server permits at most 30 seconds of future clock skew. A nonce is permanently bound to the
first request fingerprint for its action and signer.

Rows created by the pre-intent `0000` schema have no nonce or timestamp provenance. Preference
reads quarantine those legacy rows by filtering them out until the current owner overwrites the row
with a valid signed intent. A legacy attempt remains audit/indexer data, but its transaction
signature cannot be claimed by a new client observation: the repository returns a conflict.

Cancellation and attempt requests are deliberately stored as `observation: "unverified"`. They do
not set an offer to `cancelled`, `accepted`, or `settled`, and they carry no client-supplied slot or
commitment. Only program-owned, maker-bound finalized receipt/event evidence applied by the indexer
can project terminal chain state.

`GET /ready` fails closed unless the database is healthy and the configured RPC has the expected
genesis hash, an executable settlement program, a finalized matching `ProtocolConfig`, and a
configured classic-SPL USDC mint whose supply/decimals cannot masquerade as an NFT.

Offer publication starts from the current finalized floor and accepts evidence only when metadata,
protocol controls and receipts, economic source accounts, and the optional frozen lookup table are
all returned at the same RPC context slot. If the finalized view advances during those reads, the
validator retries a bounded number of times and then fails closed; it never labels older account
state with a later `checkedSlot`.
