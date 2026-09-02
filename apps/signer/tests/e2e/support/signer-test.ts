import {
  chromium,
  expect,
  test as base,
  type BrowserContext,
  type Page,
  type Worker,
} from '@playwright/test';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';

import {
  SIGNER_SECURITY_HEADERS,
  TRUSTED_SIGNER_PATH,
  TRUSTED_SIGNER_RESUME_PATH,
} from '../../../src/security-policy';

const signerRoot = resolve(import.meta.dirname, '../../..');
const distRoot = resolve(signerRoot, 'dist');
const fixtureExtensionRoot = resolve(import.meta.dirname, '../fixture-extension');

type RequestObservation = Readonly<{
  url: string;
  referer: string | null;
}>;

type SignerServer = Readonly<{
  origin: string;
  requests: RequestObservation[];
}>;

type SenderObservation = Readonly<{
  secretHelloCount: number;
  secretSenderValidated: boolean;
  resumeCount: number;
  resumeSenderUrlValidated: boolean;
  sender: null | Readonly<{
    origin: string | null;
    tabId: number | null;
    documentId: string | null;
    frameId: number | null;
    documentLifecycle: string | null;
  }>;
  currentFrame: null | Readonly<{
    url: string;
    documentId: string | null;
    documentLifecycle: string | null;
  }>;
}>;

type SignerFixtures = {
  browserContext: BrowserContext;
  controlPage: Page;
  extensionId: string;
  extensionWorker: Worker;
  signerServer: SignerServer;
};

function listen(server: Server): Promise<number> {
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        rejectListen(new Error('Signer test server did not bind a TCP port'));
        return;
      }
      resolveListen(address.port);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) => (error ? rejectClose(error) : resolveClose()));
  });
}

function contentType(pathname: string): string {
  switch (extname(pathname)) {
    case '.css':
      return 'text/css; charset=utf-8';
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'text/javascript; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

function writeNotFound(response: ServerResponse): void {
  response.writeHead(404, {
    'cache-control': 'no-store',
    'content-type': 'text/plain; charset=utf-8',
  });
  response.end('Not found');
}

async function staticFile(pathname: string): Promise<string | null> {
  const relative =
    pathname === TRUSTED_SIGNER_PATH
      ? 'extension-wallet/v1/index.html'
      : pathname === TRUSTED_SIGNER_RESUME_PATH
        ? 'extension-wallet/v1/resume/index.html'
        : pathname.slice(1);
  const resolved = resolve(distRoot, relative);
  if (resolved !== distRoot && !resolved.startsWith(`${distRoot}${sep}`)) return null;
  try {
    if (!(await stat(resolved)).isFile()) return null;
    return resolved;
  } catch {
    return null;
  }
}

async function senderObservation(controlPage: Page): Promise<SenderObservation> {
  return controlPage.evaluate(async () => {
    const runtime = (
      globalThis as unknown as {
        chrome: { runtime: { sendMessage(message: unknown): Promise<unknown> } };
      }
    ).chrome.runtime;
    return (await runtime.sendMessage({ type: 'GET_SENDER_OBSERVATION' })) as SenderObservation;
  });
}

export const test = base.extend<Record<never, never>, SignerFixtures>({
  signerServer: [
    async ({ browserName: _browserName }, use) => {
      const requests: RequestObservation[] = [];
      const server = createServer((request, response) => {
        const handle = async (): Promise<void> => {
          const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
          requests.push({
            url: requestUrl.pathname + requestUrl.search,
            referer: request.headers.referer ?? null,
          });
          if (requestUrl.pathname === '/before') {
            response.writeHead(200, {
              'cache-control': 'no-store',
              'content-security-policy': "default-src 'none'",
              'content-type': 'text/html; charset=utf-8',
              'referrer-policy': 'no-referrer',
            });
            response.end('<!doctype html><title>Before signer</title><p>Before signer</p>');
            return;
          }
          const file = await staticFile(requestUrl.pathname);
          if (file === null || requestUrl.search !== '') {
            writeNotFound(response);
            return;
          }
          response.writeHead(200, {
            ...SIGNER_SECURITY_HEADERS,
            'Content-Type': contentType(file),
          });
          response.end(await readFile(file));
        };
        void handle().catch(() => writeNotFound(response));
      });
      const port = await listen(server);
      try {
        await use({ origin: `http://127.0.0.1:${String(port)}`, requests });
      } finally {
        await close(server);
      }
    },
    { scope: 'worker' },
  ],

  browserContext: [
    async ({ browserName: _browserName }, use) => {
      const profile = await mkdtemp(join(tmpdir(), 'desk-signer-fragment-'));
      let context: BrowserContext | null = null;
      try {
        context = await chromium.launchPersistentContext(profile, {
          headless: false,
          ignoreDefaultArgs: ['--disable-back-forward-cache'],
          viewport: { width: 1100, height: 800 },
          args: [
            `--disable-extensions-except=${fixtureExtensionRoot}`,
            `--load-extension=${fixtureExtensionRoot}`,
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
          await rm(profile, { recursive: true, force: true });
        }
      }
    },
    { scope: 'worker' },
  ],

  extensionWorker: [
    async ({ browserContext }, use) => {
      const worker =
        browserContext
          .serviceWorkers()
          .find((candidate) => candidate.url().startsWith('chrome-extension://')) ??
        (await browserContext.waitForEvent('serviceworker', {
          predicate: (candidate) => candidate.url().startsWith('chrome-extension://'),
          timeout: 15_000,
        }));
      await use(worker);
    },
    { scope: 'worker' },
  ],

  extensionId: [
    async ({ extensionWorker }, use) => {
      const extensionId = new URL(extensionWorker.url()).hostname;
      if (!/^[a-p]{32}$/u.test(extensionId)) throw new Error('Fixture extension ID is invalid');
      await use(extensionId);
    },
    { scope: 'worker' },
  ],

  controlPage: [
    async ({ browserContext, extensionId }, use) => {
      const page = await browserContext.newPage();
      await page.goto(`chrome-extension://${extensionId}/control.html`);
      await use(page);
      await page.close();
    },
    { scope: 'worker' },
  ],
});

export { expect, senderObservation };
