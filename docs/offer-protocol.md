# Offer protocol V1

Status: **Provisional design contract**

Last reviewed: 2026-08-27

## Source and evidence notice

The build brief identifies `/opt/data/forge/EXTENSION_MVP_SPEC.md` as authoritative. That file is missing, so this contract is derived only from the brief and is provisional. Reconcile the wire format and all invariants with the source specification before treating V1 as frozen.

This document contains no live program ID, genesis hash, USDC mint, deployed
account, or release evidence. The explicitly labeled native-local measurements
below are from one disposable candidate run, not a devnet deployment or a
production basket limit. Values shown as symbolic names are resolved from
verified cluster configuration.

## Purpose

V1 represents an off-chain maker-signed offer to receive exactly one Solana NFT in exchange for zero or more maker NFTs and, optionally, maker-funded SPL USDC. At least one maker NFT or a positive USDC leg is required. The Desk MVP composer applies a narrower product policy and requires at least one maker NFT; canonical V1 deliberately retains the USDC-only protocol form. Acceptance settles every leg in one transaction. The offer itself is not fully stored on-chain; deterministic receipts and maker state provide fill/cancel/replay control.

The keywords `MUST`, `MUST NOT`, `SHOULD`, and `MAY` are normative design requirements, not implementation claims.

## Parties and terms

- **maker**: creates approvals and signs the canonical offer.
- **taker**: optional public key that restricts who may accept.
- **acceptor**: signer submitting the fill. This signer must own the requested NFT and, when `taker` is present, equal it.
- **get NFT**: the single NFT the maker receives.
- **give NFT**: an NFT the maker transfers to the acceptor.
- **USDC leg**: optional positive maker-to-acceptor transfer.
- **settlement authority**: PDA with seeds `[b"authority"]`; it signs token CPIs only under program logic.
- **offer hash**: SHA-256 digest of the canonical offer bytes.

## V1 semantic invariants

1. `schema_version` is exactly `1` and `chain` is implicitly Solana through the binary domain and cluster/program binding.
2. There is exactly one get NFT. Its amount is implicitly `1`.
3. There are `0..N` give NFTs, bounded by the on-chain `ProtocolConfig.max_give_nfts` value measured for that deployment.
4. There is at most one USDC leg. When present, its amount is a positive `u64` base-unit value and the mint equals `ProtocolConfig.usdc_mint`.
5. At least one give NFT or the positive USDC leg is present. The all-empty maker side is invalid.
6. USDC flows only from maker to acceptor.
7. Every NFT mint is unique; the get mint and give set are disjoint.
8. Each NFT mint has supply `1`, decimals `0`, an allowed token program/capability, and active on-chain allowlist evidence.
9. All public keys parse to exactly 32 bytes. Textual base58 is an API/UI representation only.
10. `expiry_unix` must satisfy server creation policy and is valid on-chain only while `Clock.unix_timestamp < expiry_unix`.
11. `nonce` must be at least the current maker minimum nonce at fill time.
12. `salt` is 32 bytes from a cryptographically secure random source and must not be reused intentionally.
13. Notes, labels, page URLs, images, marketplace names, source token accounts, advisory values, and fiat estimates are not part of the canonical bytes.

## Canonical binary encoding

Canonical bytes are the exact concatenation below. No JSON, length-prefixed outer wrapper, field names, padding, Unicode text, or trailing bytes are included.

| Order | Field                    | Encoding                                                     |
| ----: | ------------------------ | ------------------------------------------------------------ |
|     1 | domain tag               | ten ASCII bytes `DESK_OFFER`                                 |
|     2 | `schema_version`         | unsigned 16-bit little-endian; value `1`                     |
|     3 | `cluster_genesis_hash`   | raw 32 bytes                                                 |
|     4 | `program_id`             | raw 32-byte Solana public key                                |
|     5 | `maker`                  | raw 32-byte Solana public key                                |
|     6 | `taker_present`          | one byte, exactly `0` or `1`                                 |
|     7 | `taker`                  | raw 32-byte public key, present only when flag is `1`        |
|     8 | `get_mint`               | raw 32-byte public key                                       |
|     9 | `get_token_program`      | raw 32-byte public key                                       |
|    10 | `give_nft_count`         | unsigned 16-bit little-endian                                |
|    11 | each give NFT            | `mint [u8;32]` then `token_program [u8;32]`                  |
|    12 | `usdc_present`           | one byte, exactly `0` or `1`                                 |
|    13 | `usdc_mint`              | raw 32-byte public key, present only when flag is `1`        |
|    14 | `usdc_amount_base_units` | unsigned 64-bit little-endian, present only when flag is `1` |
|    15 | `expiry_unix`            | signed 64-bit little-endian                                  |
|    16 | `nonce`                  | unsigned 64-bit little-endian                                |
|    17 | `salt`                   | raw 32 bytes                                                 |

Before encoding, give NFTs are sorted in ascending lexicographic order of their raw 32-byte mint values. Token program bytes do not break ties because duplicate mints are invalid. The UI selection order has no effect on bytes or signature.

The decoder MUST reject:

- a wrong tag or version;
- any presence flag other than `0` or `1`;
- a give count above on-chain policy, truncated entries, or a zero give count without a present positive USDC leg;
- duplicate or cross-side mints;
- present USDC with amount zero;
- invalid public keys, integer overflow, underflow, or trailing bytes;
- non-canonical give ordering when decoding submitted canonical bytes.

After decoding a submission, the API and clients re-encode it and require byte-for-byte equality. This prevents alternate encodings from sharing semantics.

## Hash and maker signature

```text
canonical_bytes = encode_v1(offer)
offer_hash       = SHA-256(canonical_bytes)
signature_msg    = ASCII("DESK_OFFER_HASH") || u8(1) || offer_hash
maker_signature  = Ed25519.sign(maker_private_key, signature_msg)
```

The V1 signature message is exactly 48 bytes: the 15-byte ASCII tag
`DESK_OFFER_HASH`, one version byte equal to `1`, and the raw 32-byte offer
hash. The envelope is not a wallet-specific wrapper. A wallet that cannot sign
those exact bytes, or silently prefixes/transforms them, is unsupported for
offer creation. Rust, API, browser, and Solana-client tests pin the same complete
hex vector. Any change to the tag, envelope version, hash function, or layout is
a protocol change.

The API may expose `offer_hash` as 64 lowercase hexadecimal characters, but the fill-receipt PDA uses the raw 32-byte digest. Encoding or display format must not change PDA inputs.

The client must decode its own bytes and show the exact parties, mint identities, USDC amount, expiry, cluster, and fee `0` before asking the wallet to sign. The server independently verifies the signature against the decoded maker before inserting the offer.

## Domain separation

The fixed tag and schema version separate this message from unrelated wallet prompts. The exact cluster genesis hash prevents cross-cluster replay; the program ID prevents replay against another settlement program.

No environment name such as `devnet` substitutes for the genesis hash. No program ID is supplied by this document. Both values come from verified runtime/deployment configuration and must match the program's view during fill.

## Off-chain offer record

The discovery record stores at least:

- canonical bytes and maker signature;
- offer hash, cluster, program ID, maker, optional taker, expiry, nonce, and salt;
- ordered economic-leg projections;
- the maker token accounts approved for give NFTs and optional USDC;
- status, status reason, slot/finality evidence, and timestamps;
- separately stored presentation metadata such as note, page URL, and marketplace.

Source token accounts are operational fill inputs and are validated against the canonical mints and maker at execution. They are not additional canonical fields in the V1 layout above. A source substitution is acceptable only if it is still a maker-owned account for the exact signed mint with the exact current delegation and balance; it cannot alter signed economics or the recipient.

The note is limited and rendered as untrusted plain text. It does not affect bytes, hash, signature, or settlement.

## Maker authorization and publish sequence

1. Re-resolve the active page and target mint; retrieve verified cluster/program/config state.
2. Select settlement-capable, allowlisted maker NFTs and optional USDC.
3. Derive exact source accounts and the settlement-authority PDA.
4. Build token approval instructions: amount `1` for each NFT and the exact USDC amount. Simulate, review, sign, send, and confirm them under the configured confirmation policy.
5. Construct canonical fields with a current maker nonce, future expiry, and CSPRNG salt.
6. Encode, decode, validate, hash, and present the exact economic summary locally.
7. Hash the canonical bytes, construct the exact V1 48-byte signature envelope,
   and ask the maker wallet to sign that envelope.
8. Publish canonical bytes, signature, source accounts, separate presentation data, and a stable idempotency key.
9. The API re-decodes/re-encodes, verifies signature/domain/policy/allowlist/ownership/delegation, then inserts or returns the existing hash-equivalent result.

If approval succeeds but publishing fails, the post-confirmation publish-recovery record may contain only the public offer material, approval transaction signature, and idempotency state needed for that publish attempt. Separately, extension-private interruption recovery may temporarily retain an exact-bound reviewed command/message or signed transaction under threat-model E-07. Neither record may contain a seed phrase, private key, wallet provider object, raw DOM, or unrelated browsing data.

## Fill transaction

The deterministic transaction order is:

```text
[optional ComputeBudget instructions]
[optional idempotent associated-token-account creation instructions]
[Ed25519Program verification of maker, signature_envelope, maker_signature]
[desk_settlement.fill_offer(canonical_offer)]
```

Optional instructions do not weaken the requirement that the Ed25519 instruction is immediately before `fill_offer`. Any builder change must preserve the program's exact instruction-index check.

The signature is deliberately absent from `fill_offer` arguments. The
Ed25519 precompile consumes it, while `fill_offer` recomputes `offer_hash` from
the canonical bytes, reconstructs the 48-byte envelope, and requires the
immediately preceding instruction to contain the exact maker and envelope.
Passing the same 64-byte signature again would add transaction bytes without
strengthening this binding.

### Versioned transaction and lookup-table checkpoint

#### Disposable native-local candidate

The native harness builds the exact taker-bound v0 settlement shape with Test
USDC, two compute-budget instructions, every destination ATA initially absent,
and one exact frozen finalized ALT per offer. Each packet-safe N uses an isolated
disposable taker. It repeats native simulation three times and submits only a
repeatedly successful transaction for finalized execution.

| Give NFTs | Wire bytes | Accounts | Native simulation CU | Finalized CU | Outcome                                                                    |
| --------: | ---------: | -------: | -------------------- | -----------: | -------------------------------------------------------------------------- |
|         1 |       1028 |       28 | 139,872 × 3          |      139,872 | Success                                                                    |
|         2 |       1143 |       33 | 188,640 × 3          |      188,640 | Success                                                                    |
|         3 |       1258 |       38 | Not run              |      Not run | Rejected by the 1232-byte transport limit before simulation/program/config |
|         4 |       1373 |       43 | Not run              |      Not run | Rejected by the 1232-byte transport limit before simulation/program/config |

This exact run therefore recommends `max_give_nfts = 2` only for the disposable
native-local P0 candidate. It does not set a devnet, production, or deployed
limit. The sanitized record is
[`packages/localnet-p0/evidence/localnet-p0-summary.json`](../packages/localnet-p0/evidence/localnet-p0-summary.json);
the full machine report, keys, addresses, signatures, and logs remain ignored.

#### Superseded open-offer serialization model

The older deterministic fixture modeled an open offer whose ALT held only
maker-known addresses. It deliberately excluded the future taker signer, the
taker's current get-NFT source, and taker-owned destinations. That model measured
996, 1111, 1226, and 1341 wire bytes for N=1..4 respectively. Its N=3 result fit
by only six bytes, but it was neither a provisioned native execution nor a safe
configuration decision. The taker-bound native boundary above supersedes it for
the current P0 candidate.

The repository now implements deterministic create/20-address-extend/freeze
planning, serializable finalized reconciliation, extension-private exact-byte
workflow recovery with a 24-hour usability cap, and frozen-table RPC
authentication against the full reviewed snapshot. The API persists the exact offer-table binding and revalidates it at
finalized commitment. The native harness finalized nine exact per-offer table
lifecycles and verified lifecycle state after validator restart; no shared union
table was used.

Those facts do not prove a browser-wallet ALT lifecycle. The marketplace
`MAIN` world is not an authentication boundary, so neither a persistent bridge
nor a one-shot provider call is allowed. Economic extension actions remain
fail-closed until the separately authenticated signer transport in
[ADR A12](adr/A12-trusted-wallet-transport.md), the remaining lifecycle UI, and
a real browser-wallet/local-validator E2E exist. See
[ADR A10](adr/A10-compact-signature-v0-alt.md).

Before a wallet prompt, the client:

1. fetches a fresh offer record;
2. re-encodes, hashes, and verifies the maker signature;
3. reads config, allowlist, maker state, cancel/fill receipts, token accounts, metadata, balances, delegates, and chain time;
4. derives and verifies recipient token accounts;
5. builds the deterministic transaction;
6. decodes the completed message into an exact economic diff; and
7. simulates it, mapping program failures to stable user-facing errors.

Preflight is advisory. `fill_offer` remains the security boundary.

## Required on-chain validation order

`fill_offer` follows checks-before-effects:

1. Validate `ProtocolConfig`, pause state, and `fee_bps == 0`.
2. Parse canonical bytes and check tag/version, genesis hash, program ID, structural invariants, and maker.
3. Recompute the SHA-256 offer hash.
4. Reconstruct the compact signature envelope from the recomputed offer hash,
   then inspect the immediately preceding Ed25519 precompile instruction and
   match the exact maker key and envelope. The precompile verifies the embedded
   signature; never trust a caller-provided “verified” flag.
5. Require `Clock.unix_timestamp < expiry_unix`.
6. Validate the maker-state PDA and `nonce >= min_nonce`.
7. Reject an existing fill receipt for the deterministic offer-hash PDA.
8. Reject an initialized valid cancel receipt for the deterministic maker/hash PDA.
9. If `taker` is present, require it to equal the accepting signer.
10. Require the accepting signer to own the exact get-mint source with amount `1`.
11. Verify every NFT against active exact-mint or verified-collection on-chain allowlist evidence.
12. Verify mint supply, decimals, token program, metadata relationship, and capability.
13. Verify every give source is owned by maker and delegated to the authority PDA for at least `1`.
14. For USDC, verify configured mint, maker source ownership, exact authority delegation/allowance, balance, and acceptor destination.
15. Reject duplicate mints, repeated accounts, incompatible writable aliases, and accounts occupying conflicting economic roles.
16. Require each destination to be a token account for the exact mint and intended counterparty.
17. Execute checked transfers with the authority PDA: get owner-to-maker; give NFTs maker-to-acceptor; USDC maker-to-acceptor.
18. Initialize the fill receipt and emit `OfferSettledV1` with the economic summary.

Any error rolls back all transfers, receipt creation, and event effects at transaction scope. V1 has no fee transfer.

## Program state and replay controls

| State                | Deterministic seeds               | Purpose                                                          |
| -------------------- | --------------------------------- | ---------------------------------------------------------------- |
| `ProtocolConfig`     | `[b"config"]`                     | pause, fee `0`, USDC mint, token programs, basket limit          |
| settlement authority | `[b"authority"]`                  | PDA signer for delegated maker sources; no data account required |
| `AllowlistEntry`     | `[b"allow", kind_u8, key_pubkey]` | exact mint or verified collection capability                     |
| `MakerState`         | `[b"maker", maker]`               | monotonically increasing minimum nonce                           |
| `CancelReceipt`      | `[b"cancel", maker, offer_hash]`  | exact offer cancellation                                         |
| `FillReceipt`        | `[b"fill", offer_hash]`           | successful-fill replay barrier and evidence                      |

Exact cancellation initializes a deterministic cancel receipt signed by the maker. Bulk cancellation strictly advances the maker's minimum nonce. Optional token-delegate revocation is cleanup, not the cancellation security boundary.

The first valid fill consumes current ownership/delegation state and creates a fill receipt. A replay, concurrent fill, or another offer sharing a consumed source must fail through receipt, write-lock, owner, delegate, or balance checks.

## Lifecycle projection

```text
DRAFT -> OPEN -> FILL_PENDING -> SETTLED
              -> CANCELLED
              -> EXPIRED
              -> STALE
```

- `OPEN` follows confirmed approvals, valid maker signature, and accepted API publication.
- `FILL_PENDING` or `accepted` is a temporary observation while the chosen confirmation/finality threshold is pending.
- Only chain evidence for the fill receipt/event yields `SETTLED`.
- Cancellation follows chain evidence for a cancel receipt or minimum-nonce invalidation.
- `EXPIRED` is a projection of chain time; the execution check is authoritative.
- `STALE` means a current owner, delegate, balance, allowlist, capability, or account invariant fails.
- `failed` belongs to an individual attempt. It is not a terminal offer state when the offer remains fillable.
- Terminal evidence uses monotonic precedence, while slots and commitment are retained for rollback/reconciliation handling.

## Stable failure classes

Clients and API projections should map program errors without parsing prose: `OfferExpired`, `InvalidOfferSignature`, `NonceInvalidated`, `OfferCancelled`, `AlreadyFilled`, `UnauthorizedTaker`, `GetAssetOwnerMismatch`, `GiveAssetDelegateMissing`, `InsufficientUsdc`, `AssetNotAllowlisted`, `UnsupportedTokenStandard`, `DuplicateAsset`, `InvalidDestination`, and `ProtocolPaused`.

Numeric error codes must be derived from the compiled IDL; this document does not invent them.

## Compatibility rules

- Unknown schema versions fail closed.
- Adding fields to V1 bytes is forbidden, even if decoders could ignore them.
- Reverse USDC, a second fungible leg, fees, pNFT/cNFT settlement, token hooks, or a changed signing envelope requires a new schema and ADR.
- V1 clients obtain the basket limit and allowlisted capabilities from verified program configuration; they do not hard-code an unmeasured limit.
- TypeScript and Rust encoders must share checked-in golden-vector inputs and byte/hash/signature expectations.

## Required test vectors and evidence

Golden vectors must cover zero/one optional fields and invalid boundaries, including:

- the protocol-valid USDC-only form and rejection of an all-empty maker side;
- one and many give NFTs;
- absent/present taker;
- absent/present USDC and maximum `u64`;
- input-order independence after mint-byte sorting;
- Unicode note changes outside the payload;
- wrong tag/version/genesis/program/signature/message/key;
- duplicate/cross-side mint and trailing-byte rejection;
- expiry equality, cancel receipt, minimum nonce, replay, and concurrent fill;
- deliberate failure after at least one planned transfer, proving all balances and owners remain unchanged.

Expected vector bytes, hashes, signatures, benchmark limits, and test outputs must be generated by the implementation and retained as real artifacts. None is fabricated in this document.
