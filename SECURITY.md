# Security Policy

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report vulnerabilities privately via GitHub Security Advisories for this repository (or contact the repository maintainers directly with reproduction steps, affected packages/instructions, and impact assessment).

We aim to acknowledge reports within 48 hours and coordinate a fix before public disclosure.

## Trust Boundaries & Scope

- **On-chain program (`programs/desk_settlement`)** is the sole economic security boundary. Off-chain API state, client preflight checks, and marketplace presentation metadata (`note`, `marketplace`, `pageUrl`) are never trusted as authorization.
- **Non-custodial architecture**: Desk Swap holds no private keys, signing authority, user funds, or physical TCG cards. Wallets remain under direct user control via the host marketplace's wallet adapter.
- **Audit status**: This repository targets `localnet` and `devnet`. Do **not** deploy `desk_settlement` to Solana mainnet without an independent smart-contract security audit, multi-sig/timelocked admin & upgrade authority controls, and full deployment verification evidence.

See [docs/threat-model.md](docs/threat-model.md) for the complete threat model.
