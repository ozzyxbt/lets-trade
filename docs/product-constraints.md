# Product constraints

Status: **Provisional**

Last reviewed: 2026-08-27

## Source status

The build brief names `/opt/data/forge/EXTENSION_MVP_SPEC.md` as the authoritative product source. That file was checked on 2026-08-24 and is missing. Consequently, `SOLANA_EXTENSION_AGENT_BUILD_BRIEF.md` is the only available input and must be treated as provisional. This document records the brief; it does not supersede the missing source specification.

If the authoritative specification becomes available, compare it against this document and every ADR before further release work. Where they conflict, stop implementation, record the difference, and follow the authoritative specification only after the affected tests and documentation are updated.

No live marketplace selectors or endpoints, Solana program IDs, cluster addresses, benchmark results, deployment facts, transaction signatures, or release evidence are established by this document.

## Normative language

`MUST`, `MUST NOT`, `SHOULD`, and `MAY` describe product requirements. They are not claims that the current repository implements or verifies those requirements.

## Product definition

- The product is a Chrome/Brave Manifest V3 side-panel extension with the neutral code name `desk`. Its user-facing name remains configurable. `Forge` MUST NOT be permanently attached to this swap product.
- V1 is Solana-only.
- The supported browsing surfaces are Collector Crypt and Phygitals asset pages. Both require independent, evidence-backed adapters.
- A visitor MUST be able to view offers for the exact page mint without connecting a wallet.
- An offer requests exactly one target NFT. Canonical V1 can represent zero or more maker NFTs plus an optional SPL USDC leg, but at least one maker-side NFT or a positive USDC leg is required. The Desk MVP composer MUST require at least one allowlisted maker NFT and MAY add USDC; it does not expose cash-only offer creation.
- Only the current owner of the requested target NFT may accept. A specifically addressed taker must also match that owner.
- All NFT and USDC legs MUST settle in one Solana transaction, all-or-nothing. Partial fills are forbidden.
- V1 protocol fees MUST be zero on every path. A dormant future fee field MAY exist, but V1 MUST NOT transfer or collect a fee.
- Counter-offers are new offers; an existing offer is not mutated.
- Only allowlisted vaulted-slab assets with an explicitly supported settlement capability may be selected or settled.
- Values from prices or oracles are advisory. Missing or stale inputs MUST render as unavailable rather than as an invented value.
- The product MUST NOT imply affiliation with Collector Crypt, Phygitals, or another marketplace unless that relationship is documented separately.

## Economic and protocol invariants

- `get` contains exactly one NFT with amount `1`.
- At the protocol boundary, `give` contains `0..N` NFTs and at most one positive USDC leg; zero NFTs is valid only when the positive USDC leg is present. In V1, USDC flows only from maker to target owner.
- At the Desk MVP product boundary, the offer composer requires `1..N` NFTs and MAY add the positive USDC leg. This UI policy does not narrow or version the canonical V1 wire format.
- A mint cannot appear twice or on both sides of an offer.
- NFT mint accounts must have `supply = 1` and `decimals = 0`.
- Token quantities cross TypeScript boundaries as decimal strings or `bigint`, never JavaScript `number`.
- The configured USDC mint, token program, and decimals are validated from cluster state. No address or decimals value is inferred from a label.
- The canonical payload is a fixed binary V1 encoding. JSON is not signed. It binds schema version, cluster genesis hash, settlement program ID, parties, assets, expiry, nonce, and salt.
- The offer hash is SHA-256 of the canonical bytes.
- Offer expiry is enforced by Solana `Clock.unix_timestamp`; equality is expired.
- On-chain state is authoritative for fill, cancellation, minimum nonce, allowlist, pause, and expiry checks. API or UI state is never sufficient authorization.
- A deterministic fill receipt prevents same-offer replay. A cancel receipt and maker minimum nonce prevent cancelled-offer replay.
- Settlement validates the maker signature through the Ed25519 instruction immediately preceding `fill_offer` and rechecks the exact message, public key, and signature.
- The accepting signer must own the target NFT at execution time. All sources, delegates, balances, destinations, mints, metadata, token programs, and duplicate/alias conditions are checked before effects.
- Every transfer uses checked token-program operations. A failing leg must roll back the entire transaction.

The detailed provisional wire contract is in [offer-protocol.md](./offer-protocol.md).

## Asset capability boundary

| Asset form                                                        |                    Detect/display |                                          Select or settle in V1 |
| ----------------------------------------------------------------- | --------------------------------: | --------------------------------------------------------------: |
| Classic non-programmable Metaplex NFT on SPL Token                |                               Yes |                                           Yes, when allowlisted |
| Simple Token-2022 NFT without unsupported extensions              |                               Yes | Only after explicit capability flag, tests, and security review |
| Metaplex programmable NFT                                         |                               Yes |                                                              No |
| Bubblegum compressed NFT                                          |                               Yes |                                                              No |
| Token-2022 transfer-hook, confidential, or non-transferable asset |                               Yes |                                                              No |
| Unknown form                                                      | Safe unsupported/unresolved state |                                                              No |

The allowlist is enforced on-chain using a verified collection entry or an exact mint override. Being detectable, visible, or represented in an API model does not establish settlement support.

## Trust boundaries

- Marketplace DOM, page scripts, route parameters, content-script messages, API responses, and RPC responses are untrusted inputs.
- A mint detected from a page is not economic authority. It must pass exact adapter evidence, public-key parsing, RPC existence, and allowlist/capability checks.
- The side panel constructs economic intent from canonical API/RPC records, not arbitrary DOM text.
- The backend discovers and projects offers; it does not custody funds, hold user signing keys, sign settlements, or determine on-chain validity.
- No marketplace page-world wallet command path is installed. The MAIN-world route watcher emits untrusted navigation signals only; wallet discovery, connection, and signing remain disabled until a separately authenticated Desk-controlled transport satisfies [A12](./adr/A12-trusted-wallet-transport.md) and its malicious-proxy tests.
- A serialized transaction is decoded and compared with the expected program, instructions, accounts, assets, and amounts before a wallet prompt.
- Admin and upgrade authorities are separate from extension and API runtime credentials.

## Marketplace resolution boundary

- Collector Crypt and Phygitals MUST have separate route rules, selectors, payload decoders, evidence enums, and sanitized fixtures.
- Resolution requires an exact allowed host, a recognized asset route, consistent canonical/structured evidence, a valid Solana public key, an existing mint account, and supported allowlist capability.
- Conflicting candidates, missing evidence, unsupported variants, or site drift produce `unresolved` or `unsupported`; the implementation MUST NOT guess.
- Marketplace-native offers MAY later be displayed as external, read-only references when their source, asset identity, terms, observation time, and destination link are independently verified. They MUST be labeled as external and MUST NOT be represented as Desk-signed or Desk-settleable offers without a dedicated protocol integration.
- Limited production host/route evidence was observed on 2026-08-24: Collector Crypt at `collectorcrypt.com` with exact assets under `/assets/solana/<mint>`, and Phygitals at `www.phygitals.com` with cards under `/card/<slug>` and matching Next.js hydration data. No DOM selector or resolver API was established, and the observed Phygitals `CORE_NFT`/historical `CNFT` samples are detect/display-only. See [adapter-maintenance.md](./adapter-maintenance.md) for the exact evidence limits.

## Operational scope

Localnet and devnet are required targets. Mainnet deployment is outside this MVP and is forbidden without a separate readiness decision, independent Solana program audit, authority controls, and completed operational evidence.

The system includes:

- the MV3 extension route watcher, read-only panel, and fail-closed transaction review gate;
- browser-safe canonical domain code;
- the Anchor settlement program and client transaction builders;
- a Fastify discovery API, PostgreSQL storage, and an indexer/reconciler;
- fixture, unit, program, integration, and browser E2E tests;
- localnet and devnet setup, packaging, and verification workflows.

## Explicit exclusions

- Physical custody, shipment, grading, redemption, or fulfillment.
- EVM, Base, cross-chain settlement, or EVM libraries.
- Fiat, custodial or embedded wallets, backend private-key signing, gToken/Forge Pay, mobile, operating a Desk-owned order book, gacha, or social feeds. A future external marketplace-offer view remains read-only and source-attributed.
- Programmable or compressed NFT settlement before a dedicated protocol design.
- Guaranteed valuations, guaranteed execution, or marketplace partnership claims.
- Mainnet deployment as part of the MVP.

## User-facing disclosures

The product must communicate, in context:

- “Atomic settlement: all assets swap together or not at all.”
- “Oracle values are estimates only.”
- “Only allowlisted vaulted collections are supported.”
- “This extension does not custody, ship, grade, or redeem physical cards.”
- A clear “Not affiliated” statement wherever marketplace branding could imply affiliation.
- Offer notes are off-chain presentation text and do not form part of the signed economic offer.

## Evidence policy

A design requirement is not release evidence. A claim may be marked verified only with a reproducible command or observation and a retained artifact. In particular:

| Claim                               | Evidence required before it may be asserted                                                                             |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Adapter works on a live marketplace | Dated, sanitized DOM/network observation plus a passing fixture and smoke test                                          |
| Maximum basket size                 | Recorded compute, account-count, and serialized-transaction-size measurements across `1..N`                             |
| Program identity or configuration   | Cluster genesis hash, deployed program ID, executable/program-data checks, config PDA values, and authority observation |
| Atomic settlement                   | Program tests including deliberate mid-basket failure and exact pre/post balances                                       |
| Devnet success                      | Transaction signature, explorer URL, event/fill receipt, final balances, and indexer convergence                        |
| Release readiness                   | Clean install/build/test/package logs, checksums, test artifacts, and unresolved-risk review                            |

None of those artifacts is present merely because it appears in the build brief. Never place guessed values in configuration or documentation.

## Open inputs and decisions

These are evidence gaps, not permission to invent defaults:

1. Obtain `/opt/data/forge/EXTENSION_MVP_SPEC.md` and reconcile it with this provisional baseline.
2. Keep the now-recorded full public fixture addresses and sanitized route/hydration fixtures aligned with dated observations. Any DOM selector or public resolver path remains unestablished and requires new read-only reconnaissance.
3. Re-measure the safe maximum give-NFT count on the selected deployed cluster and release transaction shape. The retained native-local candidate is `2`; the brief's value `4` is not a benchmark result or production limit.
4. Confirm whether to keep the provisional safe local/devnet default—an unmistakably labeled “Test USDC”—or use actual Circle devnet USDC after its mint is independently verified. This remains a user/source-spec choice, not a silent deployment fact.
5. Record program ID, genesis hash, USDC mint, deploy slot, and admin/upgrade authority only after an actual deployment and verification.
6. Define the organization-specific authority owner, incident contacts, RPC provider, finality policy, backend/telemetry retention policy, and privacy/legal review owners. Extension-private recovery records already have the separate bounded policy in threat-model E-07.

The offer-shape conflict is resolved provisionally by [A11](./adr/A11-protocol-usdc-only-ui-policy.md): canonical V1 retains its USDC-only capability, while the Desk MVP composer requires at least one maker NFT. Reconcile this layered decision if the missing authoritative specification says otherwise.

## Related decisions

- [A1: maker-side USDC](./adr/A1-maker-side-usdc.md)
- [A2: delegated offline acceptance](./adr/A2-offline-accept-delegation.md)
- [A3: V1 NFT capability](./adr/A3-v1-nft-capability.md)
- [A4: two marketplace adapters](./adr/A4-two-marketplace-adapters.md)
- [A5: discovery backend](./adr/A5-discovery-backend.md)
- [A6: localnet and devnet](./adr/A6-cluster-scope.md)
- [A7: off-chain note](./adr/A7-offchain-offer-note.md)
- [A8: owner-bound open offers](./adr/A8-owner-bound-open-offers.md)
- [A9: on-chain expiry clock](./adr/A9-onchain-expiry-clock.md)
- [A10: compact signature and reviewed v0/ALT](./adr/A10-compact-signature-v0-alt.md)
- [A11: protocol USDC-only capability and MVP composer policy](./adr/A11-protocol-usdc-only-ui-policy.md)
- [A12: trusted wallet transport outside marketplace page world](./adr/A12-trusted-wallet-transport.md)
