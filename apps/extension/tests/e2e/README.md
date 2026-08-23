# Extension browser integration

These tests launch the real WXT `chrome-mv3` output in a fresh persistent browser context. They
cover manifest/service-worker loading, document-start injection, Collector Crypt and Phygitals
adapters, unresolved/conflicting evidence, active-tab and SPA isolation, read-only side-panel API
loading, and rejected wallet-bridge messages.

They do not exercise economic settlement, wallet approval, transaction submission, or chain
confirmation. Those actions remain disabled in this build.

## Local commands

Install the browser matching the locked Playwright version once:

```sh
pnpm exec playwright install chromium
```

Then run Chrome for Testing (the default) or Brave:

```sh
pnpm test:e2e:extension
pnpm test:e2e:extension:brave
```

The E2E build is pinned to the localnet scaffold program ID
`7b65PDRrqdsUuuAfcyBytzRUEVWae8kegi5Fyp1qJx6j`. The suite reads the built manifest and exercises
the resulting service worker, content script, MAIN-world bridge, and side-panel bundle.

`pnpm test:e2e:extension:chrome` is diagnostic only. On the currently tested branded Google Chrome
151 build, the browser ignores command-line unpacked-extension loading and never registers the MV3
service worker. Playwright's matching Chrome for Testing channel accepts those automation flags, so
it is the reproducible default. Brave 151 also accepts them on the tested host.

## CI

The persistent context is deliberately headed. On Linux CI, install the matching browser and its
system dependencies, then supply a virtual display:

```sh
pnpm exec playwright install --with-deps chromium
xvfb-run --auto-servernum pnpm test:e2e:extension
```

Use a separate job rather than the general JavaScript job so the browser download and virtual
display have an independent timeout. Worker teardown closes both loopback fixture servers and the
persistent browser context, then deletes the temporary browser profile even after a failed test.
