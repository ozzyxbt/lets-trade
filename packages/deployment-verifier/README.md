# `@desk/deployment-verifier`

Read-only, fail-closed verification of a Desk settlement deployment from finalized Solana JSON-RPC observations and exact local build artifacts.

Public entry points:

- `verifyDeployment({ rpc, expected, artifactBytes, idl, idlBytes })` performs a stable finalized read window and returns strict JSON evidence.
- `evaluateDeployment(snapshot, expected, artifacts)` is the pure verification engine.
- `HttpFinalizedRpcClient` implements the finalized RPC boundary.
- `loadDeploymentVerifierConfig(process.env)` parses the strict `DESK_VERIFY_*` CLI contract.
- Account decoders and `DeploymentEvidenceSchema` are exported for integration and retained-evidence validation.

`passed: true` requires every check to pass, including an exact local `.so` prefix match, zero-only loader capacity tail, raw IDL correlation, exact ProtocolConfig and SPL mint policy, and stable exhaustive AllowlistEntry enumeration. A missing artifact produces useful failing evidence; it is never silently treated as verified.

The verifier records the finalized stable-read slot window and closing-slot block time. It does not claim an atomic single-slot snapshot, deployment transaction, source reproducibility, Circle attestation, or mainnet readiness. The optional evidence path is create-new/no-overwrite; stdout is always available.
