# Devnet demonstration guide

Status: **Provisional script; no demo has been evidenced**

Last reviewed: 2026-08-24

## Source and evidence notice

The authoritative file named by the brief, `/opt/data/forge/EXTENSION_MVP_SPEC.md`, is missing. The brief and this guide are therefore provisional. This script must be reconciled once that source is available.

This document does not assert that the extension, adapters, wallets, program, API, indexer, deployment, or tests work. It intentionally contains no invented marketplace selector, program ID, genesis hash, USDC mint, benchmark, transaction signature, explorer link, screenshot, or release evidence.

## Demo objective

In 60–90 seconds, demonstrate that a user can browse an exact supported collectible, view offers while disconnected, connect the current target owner, review a maker-signed NFT basket plus optional test USDC, and settle every leg in one Solana devnet transaction. Success is the on-chain fill receipt/event and exact final ownership/balances, followed by indexer and panel convergence—not an animation or a submitted signature alone.

## Preconditions

Do not present the demo as successful until all items are backed by current evidence:

- [ ] The missing authoritative specification has either been supplied/reconciled or the audience is told this build remains provisional.
- [ ] Clean install, build, program/API/extension tests, and critical two-wallet E2E pass for the exact source commit.
- [ ] The safe basket limit is read from program config and backed by compute/account/message-size measurements. The brief's suggested `4` is not presented as a result.
- [ ] Devnet genesis hash, program ID, deploy slot, program-data/upgrade authority, config PDA, fee `0`, pause state, USDC mint, and allowlist are verified.
- [ ] The fungible token is labeled either actual devnet USDC with verified mint evidence or unmistakably “Test USDC.”
- [ ] The extension package checksum and manifest origins/permissions match the devnet API/RPC/program deployment and contain no secrets.
- [ ] Collector Crypt and Phygitals have sanitized fixture tests. A live page is used only when exact hosts/routes/data were actually observed and a dated smoke passes.
- [ ] Maker and owner use dedicated devnet wallets with enough SOL for fees and no production assets.
- [ ] The target owner controls the exact requested NFT. Maker controls every give NFT and enough test USDC.
- [ ] Maker approvals, canonical signature, API offer, source accounts, expiry, nonce, and allowlist/capability preflight are currently valid.
- [ ] API and indexer are ready and within the documented lag threshold.
- [ ] A backup fixture/local recording path is ready if a public marketplace or RPC becomes unavailable; it is labeled accurately as fixture-based.

## Roles and prepared state

- **Presenter:** narrates trust boundaries and does not click through a wallet review without checking it.
- **Maker wallet:** has already created the offer and may be offline during acceptance.
- **Owner wallet:** currently owns the requested target NFT and signs the one accept transaction.
- **Operator:** watches API/indexer/program logs and can stop the demo; does not expose secrets on screen.

Prepare two visible offers for the exact target mint if real, valid records are available. One should be the offer used for acceptance. Do not fabricate an offer count or advisory value to match the script. If only one exists, say one; if advisory data is absent, show `—`.

Use a human label such as “Pikachu + 400 Test USDC” only when those are the actual verified assets and exact amount. Otherwise narrate the values shown on screen.

## 60–90 second script

|   Time | Presenter action                                                                                 | Required visible proof / narration                                                                                                                                                                               |
| -----: | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|  0–10s | Open the supported exact-asset page or clearly labeled mirrored fixture and open the side panel. | Show marketplace label, canonical URL context, abbreviated mint with a copy/reveal action, allowlist/capability state, and “Not affiliated.” Never claim a fixture is live.                                      |
| 10–20s | Keep the wallet disconnected and open **This NFT**.                                              | Show offers queried for the exact mint. Say: “You can browse offers without connecting a wallet.” Missing values remain `—`.                                                                                     |
| 20–32s | Connect the dedicated owner wallet and open the chosen offer.                                    | Prove the connected public key owns the target NFT at the current slot. Show all give NFT mint identities, optional exact Test USDC amount, expiry, maker, target, and fee `0`.                                  |
| 32–43s | Pause on the review screen.                                                                      | Say: “Atomic settlement: all assets swap together or not at all. Oracle values are estimates only. Only allowlisted vaulted collections are supported.” Note that the offer note is off-chain presentation text. |
| 43–55s | Accept after fresh preflight and simulation. Review the wallet transaction, then sign/send once. | Show one Solana transaction containing optional ATA/compute instructions, maker Ed25519 verification, and one settlement fill. Do not describe multiple instructions as multiple settlements.                    |
| 55–72s | Open the cluster-aware explorer link for the actual transaction.                                 | Confirm the program ID and show all NFT and optional USDC transfers inside the same transaction, fee behavior, success/finality, fill receipt/event, and exact signature.                                        |
| 72–85s | Return to the panel and refresh state.                                                           | Show `settled` only after chain evidence, refreshed owners/balances, and indexer convergence. Say: “Browse where you already browse; all legs settle together or not at all. No physical custody.”               |

If confirmation exceeds the window, say “confirming” and use a previously captured, explicitly dated successful transaction only if it matches the same reviewed build/environment. Do not relabel a pending transaction as settled.

## Presenter review checklist

Immediately before the owner signs, verify aloud or visibly:

- exact devnet cluster and program;
- requested target NFT mint and current owner;
- every maker give-NFT mint;
- optional USDC direction maker-to-owner and exact amount;
- expiry and named/open taker condition;
- active allowlist/capability status;
- protocol fee `0`;
- no physical custody, shipping, grading, or redemption claim;
- one atomic settlement transaction and no unrelated instruction/program.

Abort if the page route, mint, wallet, cluster, program, quote, nonce, delegate, balance, allowlist, or transaction message changes after review.

## Required post-demo proof

Retain actual artifacts under the repository's release-evidence process without inserting made-up values here:

1. Source commit, extension version/package checksum, program artifact/IDL hash, and toolchain versions.
2. Devnet genesis hash, program ID, deploy slot, program-data/authority observation, config PDA values, and allowlist evidence.
3. Exact canonical offer hash and redacted human-readable decode; do not publish secrets or unnecessary signed raw bytes.
4. Accept transaction signature and direct cluster-aware explorer URL.
5. Pre/post owner and amount table for the target NFT, each give NFT, and USDC; protocol fee delta must be zero apart from network/rent costs clearly separated from protocol fees.
6. Fill receipt and decoded `OfferSettledV1` event at the recorded slot/commitment.
7. API/indexer transition and convergence timestamp, including any lag.
8. Screenshot/video artifacts with wallet secrets, local file paths containing usernames, auth tokens, and unrelated addresses redacted.

### Balance proof template

| Leg                    | Mint           | Before owner/amount | After owner/amount | Same accept tx evidence |
| ---------------------- | -------------- | ------------------- | ------------------ | ----------------------- |
| Target NFT             | **Unrecorded** | **Unrecorded**      | **Unrecorded**     | **Unrecorded**          |
| Give NFT 1             | **Unrecorded** | **Unrecorded**      | **Unrecorded**     | **Unrecorded**          |
| Additional give NFT(s) | **Unrecorded** | **Unrecorded**      | **Unrecorded**     | **Unrecorded**          |
| Optional USDC          | **Unrecorded** | **Unrecorded**      | **Unrecorded**     | **Unrecorded**          |

Delete absent rows rather than inventing values. Network fees and ATA rent are reported separately from the protocol fee.

## Failure handling during the demo

| Condition                                                     | Presenter action                                                                                                                                   |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Marketplace page does not resolve or candidates conflict      | Show “Unsupported or unresolved asset”; optionally switch to the clearly labeled sanitized fixture. Do not paste a mint manually to force success. |
| Wallet provider is missing or rejects                         | State that the user cancelled/provider is unavailable; do not loop or use backend signing.                                                         |
| Owner, delegate, balance, allowlist, nonce, or expiry changed | Show the precise stale/cancelled/expired reason and disable Accept. Use a new valid offer only after fresh preparation.                            |
| Simulation fails                                              | Do not sign. Show the stable mapped error/request ID and retain sanitized logs.                                                                    |
| Submission times out with a signature                         | Poll the same signature; do not submit a duplicate blindly.                                                                                        |
| Transaction lands but indexer lags                            | Show “Confirming/indexing,” prove chain state, and wait for reconciliation.                                                                        |
| RPC/provider is inconsistent                                  | Stop signing, verify cluster/state through an approved alternate provider, and follow the runbook.                                                 |
| Any transaction detail differs from review                    | Reject the wallet prompt and stop the demo as a security event.                                                                                    |

## Optional atomic-rollback proof

The 60–90 second happy path should be paired with a retained automated test or a separate technical segment that deliberately makes a later basket leg fail. The proof must show that no earlier NFT/USDC transfer, fill receipt, or settlement event persists. Do not intentionally corrupt a live offer during the public happy-path demo.

## Claims the demo must not make

- Mainnet readiness, production deployment, independent audit completion, or guaranteed security.
- Affiliation or partnership with Collector Crypt or Phygitals.
- Physical custody, shipment, grading, redemption, or provenance guarantees.
- Guaranteed fair value, accurate oracle pricing, or guaranteed execution.
- Support for EVM/cross-chain, pNFT, cNFT, transfer hooks, confidential/non-transferable tokens, or an unreviewed Token-2022 capability.
- A benchmarked maximum basket size without retained measurements.
- Support for a wallet or live route based only on a mock or fixture.

## Closing line

“Browse where you already browse; all legs settle together or not at all. The extension does not custody, ship, grade, or redeem physical cards, and marketplace affiliation is not implied.”
