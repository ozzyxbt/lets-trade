import { access, readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  SIGNER_HEADER_CSP,
  SIGNER_META_CSP,
  SIGNER_SECURITY_HEADERS,
  TRUSTED_SIGNER_PATH,
  TRUSTED_SIGNER_RESUME_PATH,
} from '../../src/security-policy';

const signerRoot = resolve(import.meta.dirname, '../..');

async function text(relativePath: string): Promise<string> {
  return readFile(resolve(signerRoot, relativePath), 'utf8');
}

describe('signer build and security policy', () => {
  it('keeps launch import-free and resumes only after a full document transition', async () => {
    const launch = await text('src/launch-bootstrap.ts');
    expect(launch).not.toMatch(/^\s*import\s+/mu);
    expect(launch).not.toContain('import(');
    const capture = launch.indexOf('globalThis.location.hash');
    const digest = launch.indexOf(".digest('SHA-256'");
    const secretHello = launch.indexOf("type: 'TRUSTED_SIGNER_SECRET_HELLO'");
    const redeem = launch.indexOf('await redeemSecretFragment', digest);
    const replace = launch.lastIndexOf('globalThis.location.replace(');
    expect(capture).toBeGreaterThan(-1);
    expect(digest).toBeGreaterThan(capture);
    expect(secretHello).toBeGreaterThan(-1);
    expect(redeem).toBeGreaterThan(digest);
    expect(replace).toBeGreaterThan(redeem);
    expect(launch.indexOf('const lastError = runtime.lastError')).toBeLessThan(
      launch.indexOf('if (settled) return;', launch.indexOf('const lastError = runtime.lastError')),
    );
  });

  it('keeps resume statically import-free and scrubs before dynamic loading', async () => {
    const bootstrap = await text('src/resume-bootstrap.ts');
    expect(bootstrap).not.toMatch(/^\s*import\s+(?!\()/mu);
    const capture = bootstrap.indexOf('globalThis.location.hash');
    const scrub = bootstrap.indexOf(
      "globalThis.history.replaceState(null, '', TRUSTED_SIGNER_RESUME_PATH)",
    );
    const dynamicImport = bootstrap.indexOf("import('./main')");
    expect(capture).toBeGreaterThan(-1);
    expect(scrub).toBeGreaterThan(capture);
    expect(dynamicImport).toBeGreaterThan(scrub);
  });

  it('contains no provider, prompt, persistence, telemetry, or side-channel source', async () => {
    const sourceFiles = (await readdir(resolve(signerRoot, 'src'))).filter((name) =>
      /\.(?:ts|css)$/u.test(name),
    );
    const source = (await Promise.all(sourceFiles.map((name) => text(`src/${name}`)))).join('\n');
    for (const forbidden of [
      'TRUSTED_SIGNER_PROMPT_STARTED',
      'TRUSTED_SIGNER_COMPLETE',
      'TRUSTED_SIGNER_CANCEL',
      "type: 'TRUSTED_SIGNER_HELLO'",
      'window.solana',
      'window.phantom',
      'localStorage',
      'sessionStorage',
      'indexedDB',
      'serviceWorker',
      'sendBeacon',
      'XMLHttpRequest',
      'WebSocket',
      'postMessage',
      'console.',
    ]) {
      expect(source).not.toContain(forbidden);
    }
  });

  it('builds only the exact launch and resume routes without maps or eager preload', async () => {
    const outputHtmlPaths = [
      'dist/extension-wallet/v1/index.html',
      'dist/extension-wallet/v1/resume/index.html',
    ];
    for (const outputHtmlPath of outputHtmlPaths) {
      await expect(access(resolve(signerRoot, outputHtmlPath))).resolves.toBeUndefined();
      const html = await text(outputHtmlPath);
      expect(html).toContain(`<meta name="referrer" content="no-referrer"`);
      expect(html).toContain(SIGNER_META_CSP);
      expect(html).not.toMatch(/<link[^>]+rel=["'](?:preconnect|modulepreload)/iu);
      expect(html).not.toContain('http://');
      expect(html).not.toContain('https://');
    }
    await expect(access(resolve(signerRoot, 'dist/index.html'))).rejects.toThrow();

    const assets = await readdir(resolve(signerRoot, 'dist/assets'));
    expect(assets.some((name) => name.endsWith('.map'))).toBe(false);
    expect(assets.filter((name) => name.endsWith('.js')).length).toBeGreaterThanOrEqual(3);
  });

  it('ships a deployable strict header policy in addition to the CSP meta', async () => {
    expect(TRUSTED_SIGNER_PATH).toBe('/extension-wallet/v1/');
    expect(TRUSTED_SIGNER_RESUME_PATH).toBe('/extension-wallet/v1/resume/');
    expect(SIGNER_HEADER_CSP).toContain("frame-ancestors 'none'");
    expect(SIGNER_SECURITY_HEADERS).toMatchObject({
      'Cache-Control': 'no-store, max-age=0',
      'Content-Security-Policy': SIGNER_HEADER_CSP,
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    const deployable = await text('dist/_headers');
    expect(deployable.startsWith(`${TRUSTED_SIGNER_PATH}\n`)).toBe(true);
    expect(deployable).toContain(`\n${TRUSTED_SIGNER_RESUME_PATH}\n`);
    const blocks = deployable.split(/(?=^\/)/mu);
    for (const path of [TRUSTED_SIGNER_PATH, TRUSTED_SIGNER_RESUME_PATH]) {
      const block = blocks.find((candidate) => candidate.startsWith(`${path}\n`));
      expect(block).toBeDefined();
      for (const [name, value] of Object.entries(SIGNER_SECURITY_HEADERS)) {
        expect(block).toContain(`  ${name}: ${value}`);
      }
    }
  });
});
