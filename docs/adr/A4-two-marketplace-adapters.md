# ADR A4: Ship two independent marketplace adapters

Status: **Accepted provisionally**

Date: 2026-08-24

## Source caveat

`/opt/data/forge/EXTENSION_MVP_SPEC.md` is missing. This ADR preserves assumption A4 from the available brief and is provisional.

## Context

Collector Crypt and Phygitals can expose different routes, DOM structures, hydration data, and product-to-token relationships. A generic scraper could silently resolve the wrong collectible when a site changes.

## Decision

The repository must contain separate Collector Crypt and Phygitals adapters plus sanitized, adapter-specific fixtures. Shared code is limited to types, validation primitives, and registry orchestration; one adapter must not import the other's selectors or fallback decoder.

Only mutually consistent, high-confidence evidence can resolve a page. Missing or conflicting evidence, ambiguous product variants, malformed public keys, an unsupported collection, or changed site structure produces an `unresolved` or `unsupported` state and disables economic actions.

Live hosts, route patterns, selectors, and resolver APIs must be observed read-only or provided as public fixtures before being encoded. A limited 2026-08-24 host/route/hydration snapshot is recorded in [../adapter-maintenance.md](../adapter-maintenance.md); it establishes no DOM selector or resolver API and does not authorize inference beyond that evidence.

## Consequences

- Both adapters need fixtures for a valid page, SPA navigation, missing field, malformed mint, conflicting mint, unsupported collection, and non-asset route.
- Production tests run against fixtures; a separate smoke job may observe live drift.
- Old tab context is cleared immediately on route change or failed resolution.
- Marketplace names/logos require a visible non-affiliation disclosure.
- Site drift causes loss of availability, not a guessed trade target.

## Required verification

- Dated reconnaissance notes with auth tokens and personal data removed.
- Exact evidence-source enums and multi-candidate conflict tests per adapter.
- Fixture tests independent of live uptime and a documented smoke-test owner.

See [../adapter-maintenance.md](../adapter-maintenance.md).
