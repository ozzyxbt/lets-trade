# ADR A7: Keep the offer note off-chain and outside the signature

Status: **Accepted provisionally**

Date: 2026-08-24

## Source caveat

Because `/opt/data/forge/EXTENSION_MVP_SPEC.md` is missing, this assumption A7 decision is a provisional transcription of the build brief.

## Context

A short public note improves offer presentation but is not economic settlement data. Binding it to the offer would consume canonical protocol surface, while rendering untrusted text creates abuse and XSS risks.

## Decision

The note is off-chain presentation metadata. It is not included in canonical bytes, the maker signature, the offer hash, or on-chain settlement.

Provisionally, the API interprets the brief's “140 UTF-8 characters” as at most 140 Unicode code points—not 140 bytes and not 140 grapheme clusters—and applies the same count at API and UI boundaries. It must never truncate raw UTF-8 bytes into invalid text. This interpretation remains a question for the missing source specification/user; changing it requires consistent API/UI tests but does not change signed economics. The note is rendered as plain text, never raw HTML.

The UI must explicitly say that the note is not signed economic intent and can be unavailable or moderated independently of the offer.

## Consequences

- Changing presentation metadata cannot change the on-chain economics or offer hash.
- The backend may reject or suppress abusive text without pretending the signed offer was cancelled.
- Logs and telemetry exclude full notes by default.
- Unicode-note golden vectors demonstrate that note changes do not affect canonical bytes.
- APIs must prevent control-character abuse, unsafe URLs/markup, and oversized payloads.

## Required verification

- Boundary tests at 139, 140, and 141 units under the chosen Unicode policy.
- XSS tests for markup, encoded markup, bidirectional controls, and malformed input.
- Golden test proving multiple notes yield identical economic bytes/hash.

No sanitization library or completed test result is asserted here.
