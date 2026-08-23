# Marketplace adapter maintenance

Status: **Provisional operating standard**

Last reviewed: 2026-08-24

## Source and evidence notice

`/opt/data/forge/EXTENSION_MVP_SPEC.md`, identified by the build brief as authoritative, is missing. The brief is therefore provisional. This document defines a safe evidence process and records the limited live reconnaissance snapshot below. Full public fixture addresses are now retained in the checked-in adapter fixtures/tests. This document does not invent DOM selectors, resolver endpoints, or broader smoke-test/release results.

Never fill those gaps from memory or by analogy between marketplaces.

## Verified reconnaissance snapshot

The following facts were observed read-only on 2026-08-24. They establish only the stated route/data shapes; they do not establish settlement support or a durable marketplace integration contract.

### Collector Crypt

- Production host: `collectorcrypt.com`.
- Marketplace listing path observed: `/marketplace/cards`. This is not itself an exact asset route.
- Exact Solana asset route shape observed: `/assets/solana/<base58 mint>`.
- Observed exact route mint: `49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197`. The full public value is retained in checked-in adapter tests.
- An exact route mint was sufficient page evidence for this observed route; a canonical link or JSON-LD was not required for resolution. RPC, allowlist, and capability checks remain mandatory after parsing the route segment.
- No DOM selector or public resolver API is established by this observation.

For the observed path, the adapter should accept a candidate only when the pathname has exactly the reviewed route shape, the mint segment parses as one 32-byte Solana public key, and no other credible page evidence conflicts. `/marketplace/cards` and other listing/navigation routes remain non-asset pages.

### Phygitals

- Production host: `www.phygitals.com`.
- Card route shape observed: `/card/<slug>`.
- A canonical link was observed.
- Next.js hydration data was observed at `__NEXT_DATA__.props.pageProps.dehydratedState.queries[*].state.data.json`.
- Relevant hydrated records contained `slug`, `address`, and `token_standard`. Resolution requires a record whose slug matches the exact card route and whose address parses as one Solana public key; canonical route evidence and hydration evidence must agree.
- Current sample route: `/card/2024-pokemon-japanese-scarlet-hftbs7`, with observed address `7LpmMMApfVmu75Egv7UcYteP7VJiYL3dzHNC9caWbpEK` and `token_standard` value `CORE_NFT`. The full public value is retained in a checked-in sanitized fixture. The sample is detect/display-only and settlement-unsupported under ADR A3.
- A historical observed sample used `CNFT`; compressed NFTs are likewise detect/display-only and settlement-unsupported under ADR A3.
- No DOM selector or public resolver API is established by this observation.

The live sample's full public address is available to the fixture, resolving the earlier abbreviated-address evidence gap. If the matching hydration set contains a different address, multiple candidate addresses, or an unrecognized standard, the adapter fails closed.

### Evidence limits

- These observations do not imply marketplace affiliation, API stability, or authorization to use authenticated endpoints.
- `CORE_NFT` and `CNFT` are marketplace-reported detection labels, not on-chain settlement capability grants.
- No selector/API fallback is authorized by this snapshot. New evidence paths require dated reconnaissance and fixtures.
- Live behavior must be rechecked through the maintenance workflow; a dated observation is not permanent proof.

## Safety objective

An adapter maps an untrusted marketplace page to one exact canonical Solana mint. False resolution is more harmful than no resolution because it can cause a user to review the wrong economic target. Site drift must fail closed as `unresolved` or `unsupported` and clear stale tab state.

## Adapter contract

Each marketplace implements its own `MarketplaceAdapter`:

```ts
type DetectionResult =
  | {
      kind: 'resolved';
      marketplace: 'collector_crypt' | 'phygitals';
      mintCandidate: string;
      canonicalUrl: string;
      marketplaceSlug?: string;
      evidence: DetectionEvidence[];
      confidence: 'high';
    }
  | { kind: 'unsupported' | 'unresolved'; reasonCode: string };

interface MarketplaceAdapter {
  id: 'collector_crypt' | 'phygitals';
  hosts: readonly string[];
  matches(url: URL): boolean;
  detect(input: { url: URL; document: Document }): Promise<DetectionResult>;
}
```

The shared layer may provide URL/public-key/schema validation and registry dispatch. It must not provide a generic scraper whose output becomes high confidence.

## Resolution gates

A `resolved` result requires all applicable gates in order:

1. The page origin exactly matches the reviewed allowlisted host and the URL matches that adapter's observed asset route (`collectorcrypt.com/assets/solana/<mint>` or `www.phygitals.com/card/<slug>` for the 2026-08-24 snapshot).
2. Canonical URL and route identity are internally consistent.
3. An explicit mint is read from adapter-specific structured data, hydration state, or a public asset response used by the site.
4. When several evidence paths exist, every credible candidate agrees. Any conflict is unresolved; there is no voting.
5. The candidate parses as one 32-byte Solana public key.
6. RPC confirms a mint account on the configured cluster.
7. Metadata, token program, supply/decimals, allowlist, and capability checks establish whether the asset is display-only or settlement-capable.

A slug or numeric route ID must not be transformed into a mint. A product with multiple token variants remains unsupported until the page identifies one exact tokenized asset.

## Evidence sources

Collector Crypt evidence values are limited to the brief-defined set: `route_mint`, `structured_mint`, `hydration_asset`, and `resolver_api`. The currently observed Collector Crypt path uses `route_mint`; the other enum members do not become implemented evidence without new observations. Phygitals must define its own reviewed enum from actual observations; the current evidence is a canonical route plus a matching Next.js hydration record, and it must not inherit Collector Crypt evidence labels as fallback behavior.

Evidence stored in a page context should be sufficient to debug why resolution succeeded while redacting values that could contain personal, authorization, session, or proprietary data. Raw DOM and authenticated responses do not belong in telemetry.

## Reconnaissance procedure

Perform this procedure separately for each marketplace using a public asset page and a clean browser profile where practical:

1. Record date, browser version, marketplace, public URL classification, and whether authentication was required.
2. Confirm the exact production origin and navigation behavior without mutating an account or asset.
3. Observe full-page load and SPA navigation through browser DevTools.
4. Inspect canonical-link markup, structured data, framework hydration, and public network responses for an explicit Solana mint.
5. Determine whether route values are canonical mints, opaque IDs, or slugs. Do not infer a conversion.
6. Compare at least two known asset pages and one non-asset page to avoid a page-global or collection-level false positive.
7. Capture the smallest HTML/payload fragments required by the adapter.
8. Remove cookies, authorization headers, wallet addresses unrelated to the fixture, user identifiers, analytics IDs, timestamps with identity value, and unnecessary content.
9. Write the expected canonical URL, mint, evidence type, and unsupported conditions in fixture metadata.
10. Validate the candidate against the configured Solana cluster and capability path.
11. Have a second reviewer confirm that the fixture and route rule cannot resolve a different item.

If authentication, terms, bot controls, or lack of a public exact-asset page prevents observation, record the blocker. Request a user-provided public fixture or documented integration; do not bypass controls or ship guessed logic.

## Required fixture matrix

Each adapter owns fixtures for:

| Fixture                                    | Expected behavior                                              |
| ------------------------------------------ | -------------------------------------------------------------- |
| Known valid exact-asset page               | One high-confidence candidate before RPC/capability validation |
| Full load followed by SPA asset navigation | Old route key cleared; new page independently resolved         |
| Navigate to non-asset route                | Context cleared; unsupported state                             |
| Missing explicit mint                      | Unresolved                                                     |
| Malformed public key                       | Unresolved                                                     |
| Two different credible mint candidates     | Unresolved                                                     |
| Unsupported collection/capability          | Identified for display, economic actions disabled              |
| Product page with multiple token variants  | Unsupported until one exact variant is selected                |
| Sanitized payload schema drift             | Unresolved, with stable diagnostic reason                      |

The Collector Crypt tests distinguish `/assets/solana/49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197` from the non-asset `/marketplace/cards` route. The checked-in Phygitals fixture preserves the exact `__NEXT_DATA__` nesting and slug-matched `CORE_NFT` record at `7LpmMMApfVmu75Egv7UcYteP7VJiYL3dzHNC9caWbpEK` while asserting a detect/display-only capability boundary. A sanitized historical `CNFT` fixture may exercise the same unsupported-settlement boundary. These fixture facts do not by themselves claim passing tests or current live-site stability.

Fixtures should include only the minimum required markup/data. Each has provenance metadata: capture date, source classification, sanitizer/reviewer, content hash, expected parser result, and reason it is safe to retain.

## Implementation rules

- Hosts and route rules come from reviewed configuration, not broad wildcards. Extension `host_permissions` must not use `<all_urls>`.
- Use DOM APIs and schema parsers; do not execute page-provided code, `eval`, remote scripts, or untrusted HTML.
- Hydration and JSON-LD parsers enforce byte/depth/count limits before traversal.
- Resolver calls use exact HTTPS origins, bounded timeouts, response-size limits, status/content-type checks, and Zod validation.
- A page response cannot provide economic source/destination accounts or a transaction to sign.
- Canonical URLs are parsed and normalized with the platform URL API. Labels and URLs remain untrusted presentation fields.
- Detection is debounced and abortable. A route change aborts in-flight resolver and signing work and clears the old `tabId + routeKey + mint` context.
- The content script reports candidates; background and side panel retain tab isolation and perform RPC/capability verification.
- A cached resolution is keyed by marketplace, canonical route key, cluster, and evidence version with a short explicit lifetime. It is never reused across tabs solely because URLs look similar.

## Change workflow

1. A smoke alert or reproducible report opens an adapter-drift issue with marketplace, date, affected route class, observed safe-failure code, and owner.
2. Disable only the affected resolution path or adapter through reviewed configuration if false resolution is possible. Do not loosen confidence rules to restore availability.
3. Capture and sanitize new evidence following the reconnaissance procedure.
4. Add a failing regression fixture before changing code.
5. Update the smallest adapter-specific selector/decoder and document why each evidence source remains exact.
6. Run both adapters' complete fixture suites, tab/SPA lifecycle tests, malicious-input tests, typecheck, and extension build.
7. Review the manifest diff for widened hosts or CSP/connect-src changes. Security review is required for any permission expansion or new endpoint origin.
8. Run the read-only live smoke against known public pages where authorized.
9. Record actual command outputs and observation date. Release only after unresolved/conflict fixtures still fail closed.

## Smoke monitoring

A nightly or scheduled smoke MAY check a small set of public pages without signing, wallet connection, authenticated requests, or asset mutation. It should report:

- adapter and fixture/evidence version;
- HTTP/navigation availability separately from parse correctness;
- candidate count, stable reason code, and redacted evidence types;
- RPC/capability check result separately from DOM detection;
- last success time and consecutive safe failures.

The smoke must use conservative rate limits and comply with marketplace terms. It is not part of production parsing correctness, and a passing smoke is not partnership or release evidence.

## Incident response for suspected wrong resolution

1. Disable economic actions for the affected adapter/path immediately; leave an explicit unsupported message if safe.
2. Clear cached page contexts and invalidate matching API presentation records.
3. Preserve sanitized extension logs, route keys, adapter version, and user-provided transaction signatures; never collect seed phrases or raw signed bytes in telemetry.
4. Determine whether any wallet prompt or transaction used the wrong target mint. Chain data, not DOM labels, is the evidence source.
5. If transactions may be affected, invoke the broader incident process in [runbook.md](./runbook.md) and assess a program pause through the authorized operator.
6. Add a regression fixture and document root cause before re-enabling.

## Review checklist

- [ ] Exact hosts and route patterns have dated evidence.
- [ ] No generic fallback can return high confidence.
- [ ] Conflicting candidates fail closed.
- [ ] RPC and allowlist/capability verification are separate mandatory gates.
- [ ] Old route/tab context and in-flight requests are cleared.
- [ ] Fixture provenance is sanitized and reviewed.
- [ ] Both adapter suites pass after either adapter changes.
- [ ] Host permissions, CSP, and network origins remain minimal.
- [ ] Non-affiliation copy is visible when marketplace branding appears.
- [ ] Live smoke output, if claimed, is attached as actual evidence rather than copied from this document.
