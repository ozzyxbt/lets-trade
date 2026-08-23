import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  COLLECTOR_MINT,
  COLLECTOR_URL,
  EXTENSION_OUTPUT,
  PHYGITALS_MINT,
  PHYGITALS_URL,
  PROGRAM_ID,
  expect,
  expectActiveMint,
  expectNoActiveContext,
  fulfillHtml,
  getActiveContext,
  test,
} from './support/extension-test';

test.describe.configure({ mode: 'serial' });

test('loads the real MV3 output and injects Collector Crypt at document start', async ({
  extensionContext,
  extensionControlPage,
  extensionId,
  extensionWorker,
  fixturePages,
  mockServices,
}) => {
  const diskManifest = JSON.parse(
    await readFile(join(EXTENSION_OUTPUT, 'manifest.json'), 'utf8'),
  ) as {
    manifest_version?: unknown;
    background?: { service_worker?: unknown };
    permissions?: unknown[];
    host_permissions?: unknown[];
    content_scripts?: Array<{ matches?: unknown[]; run_at?: unknown }>;
  };
  const backgroundBundle = await readFile(join(EXTENSION_OUTPUT, 'background.js'), 'utf8');
  const runtimeManifest = await extensionWorker.evaluate(() => {
    const extensionApi = (
      globalThis as unknown as {
        chrome: { runtime: { getManifest(): unknown } };
      }
    ).chrome.runtime;
    return extensionApi.getManifest();
  });

  expect(extensionWorker.url()).toBe(`chrome-extension://${extensionId}/background.js`);
  expect(diskManifest.manifest_version).toBe(3);
  expect(diskManifest.background?.service_worker).toBe('background.js');
  expect(diskManifest.permissions).toEqual(
    expect.arrayContaining(['activeTab', 'scripting', 'sidePanel']),
  );
  expect(diskManifest.host_permissions).toEqual(
    expect.arrayContaining([
      'https://collectorcrypt.com/*',
      'https://www.collectorcrypt.com/*',
      'https://phygitals.com/*',
      'https://www.phygitals.com/*',
      'http://127.0.0.1:8787/*',
      'http://127.0.0.1:8899/*',
    ]),
  );
  expect(diskManifest.content_scripts?.[0]).toMatchObject({
    run_at: 'document_start',
    matches: expect.arrayContaining([
      'https://collectorcrypt.com/*',
      'https://www.phygitals.com/*',
    ]),
  });
  expect(runtimeManifest).toMatchObject({
    manifest_version: 3,
    background: { service_worker: 'background.js' },
  });
  expect(backgroundBundle).toContain(PROGRAM_ID);

  const assetPage = await extensionContext.newPage();
  const pageErrors: string[] = [];
  assetPage.on('pageerror', (error) => pageErrors.push(error.message));
  await fulfillHtml(assetPage, 'https://collectorcrypt.com/**', fixturePages.collector);
  await assetPage.goto(COLLECTOR_URL, { waitUntil: 'domcontentloaded' });

  await expect
    .poll(async () =>
      assetPage.evaluate(() => ({
        routeWatcher: typeof Reflect.get(window, '__deskRouteWatcherV1') === 'object',
        walletBridge: typeof Reflect.get(window, '__deskWalletBridgeStateV1') === 'object',
        installerRemoved: Reflect.get(window, '__deskInstallWalletBridgeV1') === undefined,
      })),
    )
    .toEqual({ routeWatcher: true, walletBridge: true, installerRemoved: true });

  const context = await expectActiveMint(extensionControlPage, assetPage, COLLECTOR_MINT);
  expect(context).toMatchObject({
    marketplace: 'collector_crypt',
    canonicalUrl: COLLECTOR_URL,
    routeKey: COLLECTOR_URL,
    standardHint: 'classic_nft',
    economicActionsEnabled: false,
    disabledReason: 'ALLOWLIST_VERIFICATION_REQUIRED',
  });
  expect(mockServices.rpcRequests).toContainEqual({
    method: 'getAccountInfo',
    address: COLLECTOR_MINT,
  });

  const panel = await extensionContext.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await assetPage.bringToFront();
  await expect(panel.getByText(COLLECTOR_MINT)).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Make Offer' })).toBeDisabled();
  await expect(panel.getByText(/Creating and submitting transactions is disabled/)).toBeVisible();
  await expect
    .poll(() => mockServices.apiRequests)
    .toContainEqual(
      expect.objectContaining({
        method: 'GET',
        url: expect.stringContaining(COLLECTOR_MINT),
      }),
    );
  expect(pageErrors).toEqual([]);

  await panel.close();
  await assetPage.close();
});

test('resolves the exact Phygitals hydration address and fails closed on conflicts', async ({
  extensionContext,
  extensionControlPage,
  fixturePages,
  mockServices,
}) => {
  const validPage = await extensionContext.newPage();
  await fulfillHtml(validPage, 'https://www.phygitals.com/**', fixturePages.phygitals);
  await validPage.goto(PHYGITALS_URL, { waitUntil: 'domcontentloaded' });

  const context = await expectActiveMint(extensionControlPage, validPage, PHYGITALS_MINT);
  expect(context).toMatchObject({
    marketplace: 'phygitals',
    canonicalUrl: PHYGITALS_URL,
    routeKey: PHYGITALS_URL,
    standardHint: 'core_nft',
    economicActionsEnabled: false,
  });
  expect(mockServices.rpcRequests).toContainEqual({
    method: 'getAccountInfo',
    address: PHYGITALS_MINT,
  });
  await validPage.close();

  const rpcCountBeforeConflict = mockServices.rpcRequests.length;
  const conflictPage = await extensionContext.newPage();
  await fulfillHtml(conflictPage, 'https://www.phygitals.com/**', fixturePages.phygitalsConflict);
  await conflictPage.goto(PHYGITALS_URL, { waitUntil: 'domcontentloaded' });
  await expectNoActiveContext(extensionControlPage, conflictPage);
  await conflictPage.waitForTimeout(750);
  expect(mockServices.rpcRequests).toHaveLength(rpcCountBeforeConflict);

  await conflictPage.close();
});

test('selects context by active tab and clears it after unsupported SPA navigation', async ({
  extensionContext,
  extensionControlPage,
  fixturePages,
}) => {
  const collectorPage = await extensionContext.newPage();
  await fulfillHtml(collectorPage, 'https://collectorcrypt.com/**', fixturePages.collector);
  await collectorPage.goto(COLLECTOR_URL, { waitUntil: 'domcontentloaded' });
  await expectActiveMint(extensionControlPage, collectorPage, COLLECTOR_MINT);

  const phygitalsPage = await extensionContext.newPage();
  await fulfillHtml(phygitalsPage, 'https://www.phygitals.com/**', fixturePages.phygitals);
  await phygitalsPage.goto(PHYGITALS_URL, { waitUntil: 'domcontentloaded' });
  await expectActiveMint(extensionControlPage, phygitalsPage, PHYGITALS_MINT);

  const collectorContext = await expectActiveMint(
    extensionControlPage,
    collectorPage,
    COLLECTOR_MINT,
  );
  const phygitalsContext = await expectActiveMint(
    extensionControlPage,
    phygitalsPage,
    PHYGITALS_MINT,
  );
  expect(collectorContext.tabId).not.toBe(phygitalsContext.tabId);

  await collectorPage.bringToFront();
  await collectorPage.evaluate(() => {
    history.pushState({}, '', '/marketplace/cards');
  });
  await expect(collectorPage).toHaveURL('https://collectorcrypt.com/marketplace/cards');
  await expectNoActiveContext(extensionControlPage, collectorPage);
  expect(await getActiveContext(extensionControlPage)).toBeNull();

  await phygitalsPage.close();
  await collectorPage.close();
});

test('rejects wrong-channel, wrong-origin, and wrong-source bridge messages', async ({
  extensionContext,
  extensionControlPage,
  fixturePages,
}) => {
  const page = await extensionContext.newPage();
  await fulfillHtml(page, 'https://collectorcrypt.com/**', fixturePages.collector);
  await page.goto(COLLECTOR_URL, { waitUntil: 'domcontentloaded' });
  await expectActiveMint(extensionControlPage, page, COLLECTOR_MINT);

  const captureRequest = page.evaluate(
    () =>
      new Promise<string>((resolveCapture, rejectCapture) => {
        const timeout = setTimeout(() => {
          window.removeEventListener('message', listener);
          rejectCapture(new Error('Did not observe the extension wallet request'));
        }, 5_000);
        const listener = (event: MessageEvent<unknown>) => {
          const candidate = event.data as {
            protocol?: unknown;
            method?: unknown;
            ok?: unknown;
            channelId?: unknown;
          };
          if (
            event.source !== window ||
            event.origin !== location.origin ||
            candidate?.protocol !== 'desk-wallet-bridge' ||
            candidate.method !== 'discoverWallets' ||
            candidate.ok !== undefined ||
            typeof candidate.channelId !== 'string'
          ) {
            return;
          }
          clearTimeout(timeout);
          window.removeEventListener('message', listener);
          resolveCapture(candidate.channelId);
        };
        window.addEventListener('message', listener);
      }),
  );
  const discovery = extensionControlPage.evaluate(async () => {
    const runtime = (
      globalThis as unknown as {
        chrome: { runtime: { sendMessage(message: unknown): Promise<unknown> } };
      }
    ).chrome.runtime;
    return await runtime.sendMessage({
      type: 'WALLET_COMMAND',
      method: 'discoverWallets',
      payload: {},
      timeoutMs: 5_000,
    });
  });
  const [channelId, discoveryResponse] = await Promise.all([captureRequest, discovery]);
  expect(discoveryResponse).toMatchObject({
    protocol: 'desk-wallet-bridge',
    method: 'discoverWallets',
    ok: true,
    result: { wallets: expect.any(Array) },
  });

  const probe = async (mode: 'wrong-channel' | 'wrong-origin' | 'wrong-source') =>
    page.evaluate(
      async ({ activeChannel, probeMode }) => {
        const requestId = crypto.randomUUID();
        const request = {
          protocol: 'desk-wallet-bridge',
          version: 1,
          channelId: probeMode === 'wrong-channel' ? '00'.repeat(32) : activeChannel,
          requestId,
          method: 'discoverWallets',
          payload: {},
          expiresAtMs: Date.now() + 5_000,
        };
        return await new Promise<unknown>((resolveProbe) => {
          let frame: HTMLIFrameElement | null = null;
          const listener = (event: MessageEvent<unknown>) => {
            const response = event.data as { requestId?: unknown; ok?: unknown };
            if (response?.requestId !== requestId || typeof response.ok !== 'boolean') return;
            window.removeEventListener('message', listener);
            frame?.remove();
            resolveProbe(response);
          };
          window.addEventListener('message', listener);

          if (probeMode === 'wrong-origin') {
            window.dispatchEvent(
              new MessageEvent('message', {
                data: request,
                origin: 'https://malicious.invalid',
                source: window,
              }),
            );
          } else if (probeMode === 'wrong-source') {
            frame = document.createElement('iframe');
            frame.srcdoc = `<script>parent.postMessage(${JSON.stringify(request)}, '*');</script>`;
            document.body.append(frame);
          } else {
            window.postMessage(request, location.origin);
          }

          setTimeout(() => {
            window.removeEventListener('message', listener);
            frame?.remove();
            resolveProbe(null);
          }, 400);
        });
      },
      { activeChannel: channelId, probeMode: mode },
    );

  await expect(probe('wrong-channel')).resolves.toBeNull();
  await expect(probe('wrong-origin')).resolves.toBeNull();
  await expect(probe('wrong-source')).resolves.toBeNull();

  await page.close();
});
