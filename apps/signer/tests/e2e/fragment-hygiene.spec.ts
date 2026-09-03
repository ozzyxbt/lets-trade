import { createHash } from 'node:crypto';

import { expect, senderObservation, test } from './support/signer-test';

import {
  SIGNER_SECURITY_HEADERS,
  TRUSTED_SIGNER_PATH,
  TRUSTED_SIGNER_RESUME_PATH,
} from '../../src/security-policy';

const CAPABILITY = 'A'.repeat(43);

function sha256Utf8(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

test('redeems in the secret document and resumes once from a scrubbed resume document', async ({
  browserContext,
  controlPage,
  extensionId,
  signerServer,
}) => {
  const page = await browserContext.newPage();
  const consoleText: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (message) => consoleText.push(message.text()));
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto(`${signerServer.origin}/before`);
  const resumeDigestHex = sha256Utf8(CAPABILITY);
  const launchUrl = `${signerServer.origin}${TRUSTED_SIGNER_PATH}#extension=${extensionId}&capability=${CAPABILITY}`;
  const resumeLaunchUrl = `${signerServer.origin}${TRUSTED_SIGNER_RESUME_PATH}#extension=${extensionId}&resume=${resumeDigestHex}`;
  const resumeResponsePromise = page.waitForResponse(
    (response) => new URL(response.url()).pathname === TRUSTED_SIGNER_RESUME_PATH,
  );
  const launchResponse = await page.goto(launchUrl);
  expect(launchResponse?.status()).toBe(200);
  const resumeResponse = await resumeResponsePromise;
  expect(resumeResponse.status()).toBe(200);
  for (const response of [launchResponse, resumeResponse]) {
    const headers = response?.headers() ?? {};
    for (const [name, value] of Object.entries(SIGNER_SECURITY_HEADERS)) {
      expect(headers[name.toLowerCase()]).toBe(value);
    }
  }

  await expect(page).toHaveURL(`${signerServer.origin}${TRUSTED_SIGNER_RESUME_PATH}`);
  await expect.poll(async () => (await senderObservation(controlPage)).resumeCount).toBe(1);
  const observed = await senderObservation(controlPage);
  expect(observed).toMatchObject({
    secretHelloCount: 1,
    secretSenderValidated: true,
    resumeCount: 1,
    resumeSenderUrlValidated: true,
  });
  expect(observed.sender).toMatchObject({
    origin: signerServer.origin,
    frameId: 0,
    documentLifecycle: 'active',
  });
  expect(observed.sender?.tabId).toEqual(expect.any(Number));
  expect(observed.sender?.documentId).toEqual(expect.any(String));
  expect(observed.currentFrame).toEqual({
    url: `${signerServer.origin}${TRUSTED_SIGNER_RESUME_PATH}`,
    documentId: observed.sender?.documentId,
    documentLifecycle: 'active',
  });

  await expect(page.locator('html')).toHaveAttribute('data-signer-state', 'unavailable');
  await expect(page.locator('#desk-signer-status')).toContainText('unavailable');
  expect(
    await page.evaluate(
      async (capability) => ({
        href: location.href,
        hash: location.hash,
        search: location.search,
        state: history.state,
        localKeys: Object.keys(localStorage),
        sessionKeys: Object.keys(sessionStorage),
        opener: window.opener,
        serviceWorkers: (await navigator.serviceWorker.getRegistrations()).length,
        referrer: document.referrer,
        documentContainsCapability: document.documentElement.outerHTML.includes(capability),
        navigationNames: performance.getEntriesByType('navigation').map((entry) => entry.name),
        resourceNames: performance.getEntriesByType('resource').map((entry) => entry.name),
      }),
      CAPABILITY,
    ),
  ).toEqual({
    href: `${signerServer.origin}${TRUSTED_SIGNER_RESUME_PATH}`,
    hash: '',
    search: '',
    state: null,
    localKeys: [],
    sessionKeys: [],
    opener: null,
    serviceWorkers: 0,
    referrer: '',
    documentContainsCapability: false,
    // The second document's browser-owned timing snapshot retains the
    // one-time resume bearer but not the raw capability.
    navigationNames: [resumeLaunchUrl],
    resourceNames: expect.arrayContaining([
      expect.stringMatching(new RegExp(`^${signerServer.origin.replaceAll('.', '\\.')}/assets/`)),
    ]),
  });

  await page.evaluate(() => history.back());
  await expect(page).toHaveURL(`${signerServer.origin}/before`);
  await page.evaluate(() => history.forward());
  await expect(page).toHaveURL(`${signerServer.origin}${TRUSTED_SIGNER_RESUME_PATH}`);
  await expect(page.locator('html')).toHaveAttribute('data-signer-state', 'unavailable');
  await page.reload();
  await expect(page).toHaveURL(`${signerServer.origin}${TRUSTED_SIGNER_RESUME_PATH}`);
  await expect.poll(async () => (await senderObservation(controlPage)).resumeCount).toBe(1);
  expect(await senderObservation(controlPage)).toMatchObject({
    secretHelloCount: 1,
    resumeCount: 1,
  });
  expect(
    await page.evaluate(() =>
      performance.getEntriesByType('navigation').map((entry) => entry.name),
    ),
  ).toEqual([`${signerServer.origin}${TRUSTED_SIGNER_RESUME_PATH}`]);

  // `location.search` is empty for a bare `?`; byte-exact href checks reject
  // both documents before either can release another external message.
  await page.goto(
    `${signerServer.origin}${TRUSTED_SIGNER_PATH}?#extension=${extensionId}&capability=${CAPABILITY}`,
  );
  await expect(page).toHaveURL(`${signerServer.origin}${TRUSTED_SIGNER_PATH}`);
  await expect(page.locator('html')).toHaveAttribute('data-signer-state', 'unavailable');
  await page.goto(
    `${signerServer.origin}${TRUSTED_SIGNER_RESUME_PATH}?#extension=${extensionId}&resume=${resumeDigestHex}`,
  );
  await expect(page).toHaveURL(`${signerServer.origin}${TRUSTED_SIGNER_RESUME_PATH}`);
  await expect(page.locator('html')).toHaveAttribute('data-signer-state', 'unavailable');
  await expect.poll(async () => (await senderObservation(controlPage)).resumeCount).toBe(1);
  expect(await senderObservation(controlPage)).toMatchObject({
    secretHelloCount: 1,
    resumeCount: 1,
  });

  const observedText = [...consoleText, ...pageErrors, JSON.stringify(signerServer.requests)].join(
    '\n',
  );
  expect(observedText).not.toContain(CAPABILITY);
  for (const request of signerServer.requests) {
    expect(request.url).not.toContain('#');
    expect(request.url).not.toContain(CAPABILITY);
    expect(request.referer ?? '').not.toContain(CAPABILITY);
  }
  expect(signerServer.requests.every((request) => !/^https?:\/\//u.test(request.url))).toBe(true);

  await page.close();
});

test('rejects lifecycle loss while the resume application chunk is still loading', async ({
  browserContext,
  controlPage,
  extensionId,
  signerServer,
}) => {
  const before = await senderObservation(controlPage);
  const page = await browserContext.newPage();
  let releaseMainChunk!: () => void;
  let signalMainChunkRequested!: () => void;
  const mainChunkGate = new Promise<void>((resolve) => {
    releaseMainChunk = resolve;
  });
  const mainChunkRequested = new Promise<void>((resolve) => {
    signalMainChunkRequested = resolve;
  });
  await page.route('**/assets/main-*.js', async (route) => {
    signalMainChunkRequested();
    await mainChunkGate;
    await route.continue();
  });

  const resumeDigestHex = sha256Utf8(CAPABILITY);
  const navigation = page.goto(
    `${signerServer.origin}${TRUSTED_SIGNER_RESUME_PATH}#extension=${extensionId}&resume=${resumeDigestHex}`,
  );
  try {
    await mainChunkRequested;
    await page.evaluate(() => {
      globalThis.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    });
  } finally {
    releaseMainChunk();
  }
  await navigation;

  await expect(page).toHaveURL(`${signerServer.origin}${TRUSTED_SIGNER_RESUME_PATH}`);
  await expect(page.locator('html')).toHaveAttribute('data-signer-state', 'unavailable');
  await expect(page.locator('#desk-signer-status')).toContainText('unavailable');
  await expect
    .poll(async () => (await senderObservation(controlPage)).resumeCount)
    .toBe(before.resumeCount);
  await page.close();
});
