import { readFile, readdir } from 'node:fs/promises';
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
    minimum_chrome_version?: unknown;
    background?: { service_worker?: unknown };
    externally_connectable?: unknown;
    permissions?: unknown[];
    host_permissions?: unknown[];
    content_scripts?: Array<{ matches?: unknown[]; run_at?: unknown }>;
  };
  const bundlePaths = (await readdir(EXTENSION_OUTPUT, { recursive: true }))
    .filter((path) => path.endsWith('.js'))
    .map((path) => join(EXTENSION_OUTPUT, path));
  const compiledBundles = (
    await Promise.all(bundlePaths.map((path) => readFile(path, 'utf8')))
  ).join('\n');
  const runtimeManifest = await extensionWorker.evaluate(() => {
    const extensionApi = (
      globalThis as unknown as {
        chrome: { runtime: { getManifest(): unknown } };
      }
    ).chrome.runtime;
    return extensionApi.getManifest();
  });
  const hasExternalMessageListener = await extensionWorker.evaluate(() => {
    const extensionApi = (
      globalThis as unknown as {
        chrome: { runtime: { onMessageExternal: { hasListeners(): boolean } } };
      }
    ).chrome.runtime;
    return extensionApi.onMessageExternal.hasListeners();
  });

  expect(extensionWorker.url()).toBe(`chrome-extension://${extensionId}/background.js`);
  expect(diskManifest.manifest_version).toBe(3);
  expect(diskManifest.minimum_chrome_version).toBe('116');
  expect(diskManifest.externally_connectable).toBeUndefined();
  expect(diskManifest.background?.service_worker).toBe('background.js');
  expect(diskManifest.permissions).toEqual(
    expect.arrayContaining(['activeTab', 'scripting', 'sidePanel']),
  );
  expect(diskManifest.permissions).not.toContain('webNavigation');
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
    minimum_chrome_version: '116',
    background: { service_worker: 'background.js' },
  });
  expect(hasExternalMessageListener).toBe(false);
  expect(compiledBundles).toContain(PROGRAM_ID);
  expect(compiledBundles).not.toContain('wallet-standard:app-ready');
  expect(compiledBundles).not.toContain('invokePhantomWalletOnce');
  expect(compiledBundles).not.toContain('one-shot-phantom');
  expect(compiledBundles).not.toContain('requestWalletSignature');
  expect(compiledBundles).not.toContain('invokeTrustedWalletTransport');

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
    .toEqual({ routeWatcher: true, walletBridge: false, installerRemoved: true });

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
  await expect(
    panel.getByRole('button', { name: 'Wallet connection safety-gated' }),
  ).toBeDisabled();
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

test('does not expose a wallet bridge even after the page learns the route channel', async ({
  extensionContext,
  extensionControlPage,
  fixturePages,
}) => {
  const page = await extensionContext.newPage();
  await fulfillHtml(page, 'https://collectorcrypt.com/**', fixturePages.collector);
  await page.goto(COLLECTOR_URL, { waitUntil: 'domcontentloaded' });
  await expectActiveMint(extensionControlPage, page, COLLECTOR_MINT);

  const leakedChannelSigningProbe = await page.evaluate(async () => {
    const host = window as unknown as Window & {
      solana?: {
        isPhantom: boolean;
        publicKey: { toString(): string };
        connect(): Promise<void>;
        signMessage(): Promise<{ signature: Uint8Array }>;
      };
    };
    let signingCalls = 0;
    host.solana = {
      isPhantom: true,
      publicKey: {
        toString: () => '49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197',
      },
      connect: async () => undefined,
      signMessage: async () => {
        signingCalls += 1;
        return { signature: new Uint8Array(64).fill(7) };
      },
    };

    const activeChannel = await new Promise<string>((resolveChannel, rejectChannel) => {
      const timeout = setTimeout(() => {
        window.removeEventListener('message', listener);
        rejectChannel(new Error('Did not observe the route-watcher channel'));
      }, 5_000);
      const listener = (event: MessageEvent<unknown>) => {
        const candidate = event.data as { protocol?: unknown; channelId?: unknown };
        if (
          event.source !== window ||
          event.origin !== location.origin ||
          candidate?.protocol !== 'desk-route-watcher' ||
          typeof candidate.channelId !== 'string'
        ) {
          return;
        }
        clearTimeout(timeout);
        window.removeEventListener('message', listener);
        resolveChannel(candidate.channelId);
      };
      window.addEventListener('message', listener);
      // Trigger the observable route-watcher signal without changing the reviewed route.
      history.replaceState({}, '', location.href);
    });

    const requestId = crypto.randomUUID();
    const request = {
      protocol: 'desk-wallet-bridge',
      version: 1,
      channelId: activeChannel,
      requestId,
      method: 'signMessage',
      payload: {
        walletId: 'legacy:phantom',
        address: host.solana.publicKey.toString(),
        messageBase64: 'REVTS19PRkZFUg==',
      },
      expiresAtMs: Date.now() + 5_000,
    };
    const response = await new Promise<unknown>((resolveProbe) => {
      const listener = (event: MessageEvent<unknown>) => {
        const candidate = event.data as { requestId?: unknown; ok?: unknown };
        if (candidate?.requestId !== requestId || typeof candidate.ok !== 'boolean') return;
        window.removeEventListener('message', listener);
        resolveProbe(candidate);
      };
      window.addEventListener('message', listener);
      window.postMessage(request, location.origin);
      setTimeout(() => {
        window.removeEventListener('message', listener);
        resolveProbe(null);
      }, 400);
    });
    return {
      response,
      signingCalls,
      bridgeStatePresent: Reflect.get(window, '__deskWalletBridgeStateV1') !== undefined,
      bridgeInstallerPresent: Reflect.get(window, '__deskInstallWalletBridgeV1') !== undefined,
    };
  });
  expect(leakedChannelSigningProbe).toEqual({
    response: null,
    signingCalls: 0,
    bridgeStatePresent: false,
    bridgeInstallerPresent: false,
  });

  await page.evaluate((candidateAddress) => {
    const host = window as unknown as Window & {
      __deskFakePhantomCalls?: {
        connect: number;
        signMessage: number;
        signTransaction: number;
      };
    };
    const calls = { connect: 0, signMessage: 0, signTransaction: 0 };
    host.__deskFakePhantomCalls = calls;
    const account = {
      address: candidateAddress,
      features: ['solana:signMessage', 'solana:signTransaction'],
    };
    const fakePhantom = {
      name: 'Phantom',
      accounts: [account],
      features: {
        'standard:connect': {
          connect: async () => {
            calls.connect += 1;
            return { accounts: [account] };
          },
        },
        'solana:signMessage': {
          signMessage: async ({ message }: { message: Uint8Array }) => {
            calls.signMessage += 1;
            return [{ signedMessage: message, signature: new Uint8Array(64).fill(7) }];
          },
        },
        'solana:signTransaction': {
          signTransaction: async ({ transaction }: { transaction: Uint8Array }) => {
            calls.signTransaction += 1;
            return [{ signedTransaction: transaction }];
          },
        },
      },
    };
    window.addEventListener('wallet-standard:app-ready', (event) => {
      const registry = Reflect.get(event, 'detail') as {
        register(...wallets: unknown[]): () => void;
      };
      registry.register(fakePhantom);
    });
  }, COLLECTOR_MINT);

  const panel = await extensionContext.newPage();
  const extensionId = new URL(extensionControlPage.url()).host;
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await page.bringToFront();
  await expect(
    panel.getByRole('button', { name: 'Wallet connection safety-gated' }),
  ).toBeDisabled();
  await expect(panel.getByText('Verify against Phantom')).toHaveCount(0);
  await expect(panel.getByText('Read only')).toBeVisible();
  expect((await getActiveContext(extensionControlPage))?.economicActionsEnabled).toBe(false);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const host = window as unknown as Window & {
          __deskFakePhantomCalls?: {
            connect: number;
            signMessage: number;
            signTransaction: number;
          };
        };
        return host.__deskFakePhantomCalls;
      }),
    )
    .toEqual({ connect: 0, signMessage: 0, signTransaction: 0 });
  await panel.close();

  await page.close();
});
