import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const PLACEHOLDER_PROGRAM_ID = '7b65PDRrqdsUuuAfcyBytzRUEVWae8kegi5Fyp1qJx6j';
const MARKETPLACE_PATTERNS = new Set([
  'https://collectorcrypt.com/*',
  'https://www.collectorcrypt.com/*',
  'https://phygitals.com/*',
  'https://www.phygitals.com/*',
]);
const MARKETPLACE_ORIGINS = new Set(
  [...MARKETPLACE_PATTERNS].map((pattern) => pattern.slice(0, -2)),
);
const ALLOWED_PERMISSIONS = new Set([
  'activeTab',
  'notifications',
  'scripting',
  'sidePanel',
  'storage',
  'webNavigation',
]);
const REQUIRED_OUTPUTS = [
  'background.js',
  'content-scripts/content.js',
  'manifest.json',
  'sidepanel.html',
];
const FORBIDDEN_OUTPUT_NAME = /^(?:wallet-bridge|one-shot-phantom)(?:\s+\d+)?\.js$/;
const FORBIDDEN_BUNDLE_MARKERS = [
  'SOLANA_ADMIN_KEYPAIR',
  'POSTGRES_PASSWORD',
  'RPC_PROVIDER_API_KEY',
  'RPC_WEBHOOK_SECRET',
];
const FORBIDDEN_MARKETPLACE_WALLET_MARKERS = [
  '__deskWalletBridgeStateV1',
  'desk-wallet-bridge',
  'invokePhantomWalletOnce',
  'one-shot-phantom',
  'runPhantomRequestInMainWorld',
  'wallet-standard:app-ready',
];
const BASE58 = new Map(
  [...'123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'].map((character, index) => [
    character,
    index,
  ]),
);

function fail(message) {
  throw new Error(`Extension packaging refused: ${message}`);
}

function parseTarget() {
  const argument = process.argv.find((value) => value.startsWith('--target='));
  const target = argument?.slice('--target='.length);
  if (target !== 'localnet' && target !== 'devnet') {
    fail('pass exactly --target=localnet or --target=devnet');
  }
  return target;
}

function decodeBase58Length(value) {
  if (typeof value !== 'string' || value.length === 0) return -1;
  let numeric = 0n;
  for (const character of value) {
    const digit = BASE58.get(character);
    if (digit === undefined) return -1;
    numeric = numeric * 58n + BigInt(digit);
  }
  let significantBytes = 0;
  while (numeric > 0n) {
    significantBytes += 1;
    numeric >>= 8n;
  }
  let leadingZeroBytes = 0;
  while (value[leadingZeroBytes] === '1') leadingZeroBytes += 1;
  return significantBytes + leadingZeroBytes;
}

function publicUrl(name, fallback, target) {
  const raw = process.env[name] || fallback;
  if (!raw) fail(`${name} is required for ${target}`);
  const url = new URL(raw);
  if (url.username || url.password || url.hostname.includes('*') || url.search || url.hash) {
    fail(`${name} must not contain credentials, query parameters, or a fragment`);
  }
  if (target === 'devnet' && url.protocol !== 'https:') {
    fail(`${name} must use HTTPS for devnet packaging`);
  }
  if (target === 'localnet' && !['http:', 'https:'].includes(url.protocol)) {
    fail(`${name} must use HTTP(S)`);
  }
  return url.origin;
}

function optionalTrustedSignerOrigin() {
  const raw = process.env.WXT_PUBLIC_TRUSTED_SIGNER_ORIGIN;
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail('WXT_PUBLIC_TRUSTED_SIGNER_ORIGIN must be one separate exact HTTPS origin');
  }
  if (
    url.protocol !== 'https:' ||
    url.origin !== raw ||
    url.username ||
    url.password ||
    url.hostname.includes('*') ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    MARKETPLACE_ORIGINS.has(raw)
  ) {
    fail('WXT_PUBLIC_TRUSTED_SIGNER_ORIGIN must be one separate exact HTTPS origin');
  }
  return raw;
}

function walkFiles(root) {
  const output = [];
  for (const name of readdirSync(root)) {
    const path = resolve(root, name);
    if (statSync(path).isDirectory()) output.push(...walkFiles(path));
    else output.push(path);
  }
  return output;
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const target = parseTarget();
const root = resolve(import.meta.dirname, '..');
const apiOrigin = publicUrl(
  'WXT_PUBLIC_API_URL',
  target === 'localnet' ? 'http://127.0.0.1:8787' : undefined,
  target,
);
const rpcOrigin = publicUrl(
  'WXT_PUBLIC_SOLANA_RPC_HTTP',
  target === 'localnet' ? 'http://127.0.0.1:8899' : undefined,
  target,
);
const trustedSignerOrigin = optionalTrustedSignerOrigin();
if (trustedSignerOrigin === apiOrigin || trustedSignerOrigin === rpcOrigin) {
  fail('trusted signer origin must differ from API and RPC origins');
}
const programId =
  process.env.WXT_PUBLIC_PROGRAM_ID || (target === 'localnet' ? PLACEHOLDER_PROGRAM_ID : undefined);
if (decodeBase58Length(programId) !== 32) {
  fail(`WXT_PUBLIC_PROGRAM_ID must be a 32-byte key for ${target}`);
}
if (target === 'devnet') {
  if (programId === PLACEHOLDER_PROGRAM_ID)
    fail('the scaffold program ID is not a devnet deployment');
}

const packageManager = process.env.npm_execpath;
if (!packageManager) fail('run this script through the pinned pnpm package script');
const build = spawnSync(process.execPath, [packageManager, '--filter', '@desk/extension', 'zip'], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    WXT_PUBLIC_API_URL: apiOrigin,
    WXT_PUBLIC_SOLANA_CLUSTER: target,
    WXT_PUBLIC_SOLANA_RPC_HTTP: rpcOrigin,
    WXT_PUBLIC_PROGRAM_ID: programId,
  },
});
if (build.status !== 0) fail(`WXT zip failed with exit code ${String(build.status)}`);

const outputRoot = resolve(root, 'apps/extension/.output/chrome-mv3');
for (const relative of REQUIRED_OUTPUTS) {
  if (!existsSync(resolve(outputRoot, relative))) fail(`missing output ${relative}`);
}
for (const path of walkFiles(outputRoot)) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (FORBIDDEN_OUTPUT_NAME.test(name)) {
    fail(`marketplace page-world wallet transport output is forbidden: ${name}`);
  }
}

const manifest = JSON.parse(readFileSync(resolve(outputRoot, 'manifest.json'), 'utf8'));
if (manifest.manifest_version !== 3) fail('manifest is not MV3');
if (manifest.minimum_chrome_version !== '106') {
  fail('minimum Chrome version must preserve document-bound signer sender fields');
}
const externalMatches = manifest.externally_connectable?.matches ?? [];
if (trustedSignerOrigin === null) {
  if (manifest.externally_connectable !== undefined || externalMatches.length !== 0) {
    fail('default packages must omit externally_connectable entirely');
  }
  if ((manifest.permissions ?? []).includes('webNavigation')) {
    fail('default packages must omit trusted-signer-only webNavigation permission');
  }
} else if (
  Object.keys(manifest.externally_connectable ?? {}).length !== 1 ||
  externalMatches.length !== 1 ||
  externalMatches[0] !== `${trustedSignerOrigin}/*`
) {
  fail('externally_connectable must name only the configured trusted signer origin');
} else if (!(manifest.permissions ?? []).includes('webNavigation')) {
  fail('configured trusted signer packages require webNavigation document binding');
}
if (JSON.stringify(manifest.web_accessible_resources ?? []).includes('wallet-bridge')) {
  fail('persistent page-world wallet bridge must not be web-accessible');
}
for (const permission of manifest.permissions ?? []) {
  if (!ALLOWED_PERMISSIONS.has(permission)) fail(`unexpected permission ${permission}`);
}
const expectedNetworkPatterns = new Set([apiOrigin, rpcOrigin].map((origin) => `${origin}/*`));
for (const pattern of manifest.host_permissions ?? []) {
  if (!MARKETPLACE_PATTERNS.has(pattern) && !expectedNetworkPatterns.has(pattern)) {
    fail(`unexpected host permission ${pattern}`);
  }
}
for (const required of MARKETPLACE_PATTERNS) {
  if (!(manifest.host_permissions ?? []).includes(required)) {
    fail(`missing marketplace host permission ${required}`);
  }
}
for (const required of expectedNetworkPatterns) {
  if (!(manifest.host_permissions ?? []).includes(required)) {
    fail(`missing API/RPC host permission ${required}`);
  }
}
if ((manifest.host_permissions ?? []).includes('<all_urls>')) fail('<all_urls> is forbidden');
const csp = manifest.content_security_policy?.extension_pages;
if (typeof csp !== 'string' || csp.includes('unsafe-eval') || /script-src[^;]*https?:/.test(csp)) {
  fail('extension CSP does not enforce local-only executable code');
}
for (const origin of new Set([apiOrigin, rpcOrigin])) {
  if (!csp.includes(origin)) fail(`extension CSP is missing connect-src origin ${origin}`);
}

let compiledProgramIdFound = false;
for (const path of walkFiles(outputRoot).filter((value) => /\.(?:html|js|json)$/.test(value))) {
  const contents = readFileSync(path, 'utf8');
  if (contents.includes(programId)) compiledProgramIdFound = true;
  for (const marker of FORBIDDEN_BUNDLE_MARKERS) {
    if (contents.includes(marker)) fail(`server-only environment name ${marker} found in bundle`);
  }
  for (const marker of FORBIDDEN_MARKETPLACE_WALLET_MARKERS) {
    if (contents.includes(marker)) {
      fail(`marketplace page-world wallet transport marker ${marker} found in bundle`);
    }
  }
}
if (!compiledProgramIdFound) {
  fail('configured settlement program ID is missing from the compiled extension');
}

const zipFiles = readdirSync(resolve(root, 'apps/extension/.output'))
  .filter((name) => name.endsWith('.zip'))
  .map((name) => resolve(root, 'apps/extension/.output', name));
if (zipFiles.length !== 1) fail(`expected one ZIP artifact, found ${zipFiles.length}`);
console.info(`Extension package: ${zipFiles[0]}`);
console.info(`SHA-256: ${sha256(zipFiles[0])}`);
console.info(`Target: ${target}; API: ${apiOrigin}; RPC: ${rpcOrigin}`);
