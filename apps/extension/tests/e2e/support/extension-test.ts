import {
  chromium,
  expect,
  test as base,
  type BrowserContext,
  type Page,
  type Worker,
} from '@playwright/test';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const COLLECTOR_MINT = '49DHPHUUkpUkUcsF7CgTTnfJjabQgGzPzZke54vXC197';
export const COLLECTOR_URL = `https://collectorcrypt.com/assets/solana/${COLLECTOR_MINT}`;
export const PHYGITALS_MINT = '7LpmMMApfVmu75Egv7UcYteP7VJiYL3dzHNC9caWbpEK';
export const PHYGITALS_URL = 'https://www.phygitals.com/card/2024-pokemon-japanese-scarlet-hftbs7';
export const PROGRAM_ID = '7b65PDRrqdsUuuAfcyBytzRUEVWae8kegi5Fyp1qJx6j';

const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const NON_TOKEN_OWNER = 'BPFLoaderUpgradeab1e11111111111111111111111';
const currentDirectory = dirname(fileURLToPath(import.meta.url));

export const EXTENSION_ROOT = resolve(currentDirectory, '../../..');
export const EXTENSION_OUTPUT = join(EXTENSION_ROOT, '.output/chrome-mv3');

type ActiveContext = {
  tabId: number;
  marketplace: 'collector_crypt' | 'phygitals';
  canonicalUrl: string;
  mint: string;
  routeKey: string;
  standardHint: string;
  economicActionsEnabled: boolean;
  disabledReason: string;
};

type ActiveContextResponse = { context: ActiveContext | null };

type FixturePages = {
  collector: string;
  phygitals: string;
  phygitalsConflict: string;
};

type RpcObservation = {
  method: string | null;
  address: string | null;
};

type MockServices = {
  apiRequests: Array<{
    method: string | null;
    url: string | null;
    requestedPrivateNetwork: string | null;
  }>;
  rpcRequests: RpcObservation[];
  pauseNextRpc(address: string): { requested: Promise<void>; release(): void };
};

type ExtensionWorkerFixtures = {
  fixturePages: FixturePages;
  mockServices: MockServices;
  extensionContext: BrowserContext;
  extensionWorker: Worker;
  extensionId: string;
  extensionControlPage: Page;
};

function corsHeaders(): Record<string, string> {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-private-network': 'true',
    'cache-control': 'no-store',
  };
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    ...corsHeaders(),
    'content-type': 'application/json; charset=utf-8',
  });
  response.end(JSON.stringify(value));
}

function handleOptions(request: IncomingMessage, response: ServerResponse): boolean {
  if (request.method !== 'OPTIONS') return false;
  response.writeHead(204, corsHeaders());
  response.end();
  return true;
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw.length === 0 ? null : (JSON.parse(raw) as unknown);
}

function rpcAccount(address: string | null): unknown {
  if (address === COLLECTOR_MINT) {
    return {
      executable: false,
      owner: TOKEN_PROGRAM_ID,
      data: {
        program: 'spl-token',
        parsed: { type: 'mint', info: { decimals: 0, supply: '1' } },
      },
    };
  }
  if (address === PHYGITALS_MINT) {
    return {
      executable: false,
      owner: NON_TOKEN_OWNER,
      data: ['', 'base64'],
    };
  }
  return null;
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (error: Error) => rejectListen(error);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      resolveListen();
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) => (error ? rejectClose(error) : resolveClose()));
  });
}

function executableFor(browserName: string): string {
  const override = process.env.DESK_E2E_BROWSER_EXECUTABLE;
  if (override) return override;
  if (browserName === 'chromium') {
    return chromium.executablePath();
  }
  if (browserName === 'chrome') {
    return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  }
  if (browserName === 'brave') {
    return '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
  }
  throw new Error(`Unsupported DESK_E2E_BROWSER value: ${browserName}`);
}

export async function fulfillHtml(page: Page, urlPattern: string, body: string): Promise<void> {
  await page.route(urlPattern, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      headers: { 'cache-control': 'no-store' },
      body,
    });
  });
}

export async function getActiveContext(controlPage: Page): Promise<ActiveContext | null> {
  return controlPage.evaluate(async () => {
    const runtime = (
      globalThis as unknown as {
        chrome: { runtime: { sendMessage(message: unknown): Promise<unknown> } };
      }
    ).chrome.runtime;
    const response = (await runtime.sendMessage({
      type: 'GET_ACTIVE_TAB_CONTEXT',
    })) as ActiveContextResponse;
    return response.context;
  });
}

export async function expectActiveMint(
  controlPage: Page,
  page: Page,
  mint: string,
): Promise<ActiveContext> {
  await page.bringToFront();
  await expect.poll(async () => (await getActiveContext(controlPage))?.mint ?? null).toBe(mint);
  const context = await getActiveContext(controlPage);
  if (!context) throw new Error(`Active context disappeared after resolving ${mint}`);
  return context;
}

export async function expectNoActiveContext(controlPage: Page, page: Page): Promise<void> {
  await page.bringToFront();
  await expect.poll(async () => await getActiveContext(controlPage)).toBeNull();
}

export const test = base.extend<Record<never, never>, ExtensionWorkerFixtures>({
  fixturePages: [
    async ({ browserName: _playwrightBrowserName }, use) => {
      await use({
        collector: await readFile(
          resolve(currentDirectory, '../../fixtures/collector-valid.html'),
          'utf8',
        ),
        phygitals: await readFile(
          resolve(currentDirectory, '../../fixtures/phygitals-valid.html'),
          'utf8',
        ),
        phygitalsConflict: await readFile(
          resolve(currentDirectory, '../../fixtures/phygitals-conflict.html'),
          'utf8',
        ),
      });
    },
    { scope: 'worker' },
  ],

  mockServices: [
    async ({ browserName: _playwrightBrowserName }, use) => {
      const heldRequests: Array<{
        address: string;
        requested(): void;
        released: Promise<void>;
        release(): void;
      }> = [];
      const observations: MockServices = {
        apiRequests: [],
        rpcRequests: [],
        pauseNextRpc(address) {
          let requested!: () => void;
          let release!: () => void;
          const requestObserved = new Promise<void>((resolve) => (requested = resolve));
          const released = new Promise<void>((resolve) => (release = resolve));
          heldRequests.push({ address, requested, released, release });
          return { requested: requestObserved, release };
        },
      };
      const apiServer = createServer((request, response) => {
        const requestedPrivateNetwork = request.headers['access-control-request-private-network'];
        observations.apiRequests.push({
          method: request.method ?? null,
          url: request.url ?? null,
          requestedPrivateNetwork: Array.isArray(requestedPrivateNetwork)
            ? requestedPrivateNetwork.join(',')
            : (requestedPrivateNetwork ?? null),
        });
        if (handleOptions(request, response)) return;
        if (request.method === 'GET' && request.url?.startsWith('/v1/offers?')) {
          sendJson(response, 200, { items: [], nextCursor: null });
          return;
        }
        sendJson(response, 404, { error: 'E2E route not mocked' });
      });
      const rpcServer = createServer((request, response) => {
        if (handleOptions(request, response)) return;
        void readJsonBody(request)
          .then(async (raw) => {
            const body = raw as {
              id?: unknown;
              method?: unknown;
              params?: unknown[];
            } | null;
            const method = typeof body?.method === 'string' ? body.method : null;
            const address = typeof body?.params?.[0] === 'string' ? body.params[0] : null;
            observations.rpcRequests.push({ method, address });
            const heldIndex = heldRequests.findIndex((held) => held.address === address);
            if (heldIndex !== -1) {
              const held = heldRequests.splice(heldIndex, 1)[0]!;
              held.requested();
              await held.released;
            }
            sendJson(response, 200, {
              jsonrpc: '2.0',
              id: body?.id ?? null,
              result: { context: { slot: 4242 }, value: rpcAccount(address) },
            });
          })
          .catch(() => sendJson(response, 400, { error: 'Invalid JSON-RPC body' }));
      });

      try {
        await listen(apiServer, 8787);
        await listen(rpcServer, 8899);
        await use(observations);
      } finally {
        for (const held of heldRequests) held.release();
        await Promise.all([
          apiServer.listening ? close(apiServer) : Promise.resolve(),
          rpcServer.listening ? close(rpcServer) : Promise.resolve(),
        ]);
      }
    },
    { scope: 'worker' },
  ],

  extensionContext: [
    async ({ mockServices: _mockServices }, use) => {
      const browserName = process.env.DESK_E2E_BROWSER ?? 'chromium';
      const executablePath = executableFor(browserName);
      await access(executablePath);
      await access(join(EXTENSION_OUTPUT, 'manifest.json'));

      const userDataDirectory = await mkdtemp(join(tmpdir(), `desk-extension-${browserName}-`));
      let context: BrowserContext | null = null;
      try {
        context = await chromium.launchPersistentContext(userDataDirectory, {
          executablePath,
          headless: false,
          viewport: { width: 1280, height: 900 },
          args: [
            `--disable-extensions-except=${EXTENSION_OUTPUT}`,
            `--load-extension=${EXTENSION_OUTPUT}`,
            '--disable-component-update',
            '--no-default-browser-check',
            '--no-first-run',
          ],
        });
        await use(context);
      } finally {
        try {
          await context?.close();
        } finally {
          await rm(userDataDirectory, { recursive: true, force: true });
        }
      }
    },
    { scope: 'worker' },
  ],

  extensionWorker: [
    async ({ extensionContext }, use) => {
      const existing = extensionContext
        .serviceWorkers()
        .find((worker) => worker.url().startsWith('chrome-extension://'));
      const worker =
        existing ??
        (await extensionContext.waitForEvent('serviceworker', {
          predicate: (candidate) => candidate.url().startsWith('chrome-extension://'),
          timeout: 15_000,
        }));
      if (!worker) {
        throw new Error(
          'The selected system browser started, but it did not load the unpacked MV3 service worker.',
        );
      }
      await use(worker);
    },
    { scope: 'worker' },
  ],

  extensionId: [
    async ({ extensionWorker }, use) => {
      const extensionId = new URL(extensionWorker.url()).hostname;
      if (!extensionId)
        throw new Error('The loaded MV3 worker URL did not contain an extension ID');
      await use(extensionId);
    },
    { scope: 'worker' },
  ],

  extensionControlPage: [
    async ({ extensionContext, extensionId }, use) => {
      const page = await extensionContext.newPage();
      await page.goto(`chrome-extension://${extensionId}/sidepanel.html?e2e-control=1`);
      await use(page);
      await page.close();
    },
    { scope: 'worker' },
  ],
});

export { expect };
