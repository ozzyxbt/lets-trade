import {
  PHYGITALS_MINT,
  PHYGITALS_URL,
  expect,
  fulfillHtml,
  getActiveContext,
  test,
} from './support/extension-test';

test('a late RPC result cannot restore a context invalidated by conflicting page data', async ({
  extensionContext,
  extensionControlPage,
  extensionWorker,
  fixturePages,
  mockServices,
}) => {
  // Observe the real content-script message so releasing the RPC is ordered
  // after the background has handled the unresolved detection.
  await extensionWorker.evaluate(() => {
    const host = globalThis as unknown as {
      deskContextRace?: {
        unresolved: boolean;
        rpcBodyRead: boolean;
        restore(): void;
      };
      chrome: {
        runtime: {
          onMessage: {
            addListener(listener: (message: { type?: string }) => void): void;
            removeListener(listener: (message: { type?: string }) => void): void;
          };
        };
      };
    };
    const observeMessage = (message: { type?: string }) => {
      if (message.type === 'PAGE_ASSET_UNRESOLVED') host.deskContextRace!.unresolved = true;
    };
    const originalFetch = fetch;
    host.deskContextRace = {
      unresolved: false,
      rpcBodyRead: false,
      restore() {
        globalThis.fetch = originalFetch;
        host.chrome.runtime.onMessage.removeListener(observeMessage);
      },
    };
    host.chrome.runtime.onMessage.addListener(observeMessage);
    globalThis.fetch = async (...args) => {
      const response = await originalFetch(...args);
      if (String(args[0]) !== 'http://127.0.0.1:8899') return response;
      const originalJson = response.json.bind(response);
      response.json = async () => {
        const body: unknown = await originalJson();
        host.deskContextRace!.rpcBodyRead = true;
        return body;
      };
      return response;
    };
  });

  const heldRpc = mockServices.pauseNextRpc(PHYGITALS_MINT);
  const page = await extensionContext.newPage();
  try {
    await fulfillHtml(page, 'https://www.phygitals.com/**', fixturePages.phygitals);
    await page.goto(PHYGITALS_URL, { waitUntil: 'domcontentloaded' });
    await heldRpc.requested;
    await extensionWorker.evaluate(() => {
      (Reflect.get(globalThis, 'deskContextRace') as { unresolved: boolean }).unresolved = false;
    });
    await page.evaluate(() => {
      const hydration = document.querySelector('#__NEXT_DATA__');
      if (!hydration) throw new Error('Missing hydration fixture');
      hydration.textContent = hydration.textContent!.replace(
        '"reissued_address": null',
        '"reissued_address": "8DdYQw3EqxdX5HAMuhH57tfko9jjL7bNYRx6xqh2RaHM"',
      );
      // The content observer watches body changes, matching hydration rerenders.
      document.body.append(document.createElement('div'));
    });
    await expect
      .poll(() =>
        extensionWorker.evaluate(
          () => (Reflect.get(globalThis, 'deskContextRace') as { unresolved: boolean }).unresolved,
        ),
      )
      .toBe(true);

    heldRpc.release();
    await expect
      .poll(() =>
        extensionWorker.evaluate(
          () =>
            (Reflect.get(globalThis, 'deskContextRace') as { rpcBodyRead: boolean }).rpcBodyRead,
        ),
      )
      .toBe(true);
    // This round trip runs after the completed RPC continuation in the worker.
    await page.bringToFront();
    expect(await getActiveContext(extensionControlPage)).toBeNull();
  } finally {
    heldRpc.release();
    await page.close();
    await extensionWorker.evaluate(() => {
      (Reflect.get(globalThis, 'deskContextRace') as { restore(): void }).restore();
    });
  }
});
