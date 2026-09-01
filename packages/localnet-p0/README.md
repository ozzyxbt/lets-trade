# Native local-validator P0 harness

This package runs the settlement P0 lifecycle against a disposable native Agave validator. It is intentionally separate from unit tests: every successful lifecycle signature is observed at `finalized`, failed economic cases are submitted as real transactions, and the validator is restarted before persistence is accepted.

## Prerequisites and commands

The harness requires the compiled program at `target/deploy/desk_settlement.so` and Agave/Solana `2.3.0` with `spl-token 5.3.0`.

```sh
pnpm anchor:build
pnpm localnet:toolchain:install # checksum-verified macOS arm64 helper
pnpm test:p0:localnet
```

On another platform, install the same versions yourself and point the harness at their `bin` directory:

```sh
DESK_SOLANA_BIN_DIR=/absolute/path/to/bin pnpm test:p0:localnet
```

`DESK_LOCALNET_RPC_PORT` selects an unused port (default `18899`). `DESK_LOCALNET_BENCHMARK_RUNS` may be `3..10` and defaults to three samples per packet-safe candidate.

## What it proves

- Disposable admin, maker, lifecycle taker, deliberately unauthorized wallet, and one isolated taker per benchmark N; classic test NFTs with valid local Metaplex metadata; Test USDC; on-chain config; mint allowlists; maker state; and exact delegations.
- One frozen address lookup table per offer. Each table contains only that offer's deterministic maker-known publication roles, passes exact snapshot equality, and has finalized create/extend/freeze evidence. A shared union table is never used.
- The local config is seeded with `max_give_nfts=2`. The benchmark still measures transaction shape for N=1 through N=4 before submission. N=3 and N=4 are transport-level packet probes, not program/config rejections.
- For each packet-safe N: exact serialized wire bytes/account counts, three or more native simulation CU samples, and a finalized executed transaction. Each N has a distinct taker, and the harness fetches finalized pre-state to enforce that every destination ATA (including Test USDC) is absent before submission. Safe max is emitted only when contiguous repeated successes and the immediate first-failure boundary justify it.
- Finalized real-transaction negatives: replay, wrong/unauthorized taker, expiry, revoked delegation, cancellation/idempotent cancellation, a deliberately invalid maker NFT leg after the atomic fill (all earlier NFT/USDC/receipt effects roll back), and two competing fills with distinct blockhashes (exactly one settlement and receipt).
- A graceful validator restart followed by finalized config, cancel receipt, fill receipt, and token-balance checks.
- Before teardown, the restarted validator is independently read through the
  fail-closed deployment verifier at `finalized`. The verifier checks the exact
  genesis, executable upgradeable program and authority, local program bytes and
  IDL, protocol config, Test USDC mint, and exhaustive mint allowlist. A failed
  required check fails the harness.

## Evidence and secret handling

The machine-readable report is written to:

```text
.local/localnet-p0/evidence/report.json
```

The harness mechanically derives the tracked `evidence/localnet-p0-summary.json` from the same in-memory passing report, after the terminal safe-max, lifecycle, restart, and read-only deployment-verification assertions. It writes that summary through a same-directory temporary file and atomic rename, and includes the ignored full report's SHA-256. The summary contains the toolchain, program artifact hash, N=1..4 measurements, pass booleans, restart result, and a non-secret local verifier pass marker, but no disposable address, signature, log, or key. It is neither deployment proof nor release evidence; rerun the harness whenever the program artifact, IDL, settlement client, or verifier changes.

Generated keypairs live only below `.local/localnet-p0/keys`, are written with mode `0600`, and are replaced at the beginning of every run. The complete `.local` tree and compiled `dist` output are gitignored. Never copy a fixture keypair into source control or use it outside the disposable local validator.

`safeMaxRecommendation` in the report is explicitly a local test candidate. The harness does not mutate any deployed production configuration.

## Browser E2E reuse

The current command is a deterministic one-shot proof: it owns the validator lifecycle and stops it after writing the report. Its seeding functions and ignored key paths can be reused for a Chrome economic E2E, but the command is not yet a long-lived fixture server. A browser fixture should add a fresh unconsumed offer, export only an ignored local manifest (RPC/genesis/program, canonical offer, maker signature, exact ALT, account roles, and mock-wallet taker key path), keep the validator alive for the Playwright worker, and terminate it in global teardown. The mock wallet must still exercise the extension's real prepare -> simulate -> one-shot sign -> send -> finalized background path; directly submitting the fixture keypair from Node would not prove that flow.
