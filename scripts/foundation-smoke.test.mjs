import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function read(relativePath) {
  return readFile(path.join(root, relativePath), 'utf8');
}

test('workspace and toolchain pins agree', async () => {
  const packageJson = JSON.parse(await read('package.json'));
  const anchorConfig = await read('Anchor.toml');
  const cargoManifest = await read('Cargo.toml');
  const rustToolchain = await read('rust-toolchain.toml');

  assert.equal(packageJson.packageManager, 'pnpm@9.0.5');
  assert.equal(packageJson.engines.node, '>=22.0.0 <23');
  assert.equal(packageJson.license, 'MIT');
  assert.match(anchorConfig, /anchor_version = "0\.32\.1"/u);
  assert.match(anchorConfig, /solana_version = "2\.3\.0"/u);
  assert.match(cargoManifest, /license = "MIT"/u);
  assert.match(cargoManifest, /anchor-lang = \{ version = "=0\.32\.1" \}/u);
  assert.match(rustToolchain, /channel = "1\.89\.0"/u);
});

test('workspace discovers apps, packages, and examples without including onchain crates', async () => {
  const workspace = await read('pnpm-workspace.yaml');

  assert.match(workspace, /- apps\/\*/u);
  assert.match(workspace, /- packages\/\*/u);
  assert.match(workspace, /- examples\/\*/u);
  assert.doesNotMatch(workspace, /programs\/\*/u);
});

test('example environment does not expose server secrets as public variables', async () => {
  const env = await read('.env.example');
  const publicAssignments = env.split('\n').filter((line) => line.startsWith('VITE_DESK_'));

  assert.deepEqual(
    publicAssignments.map((assignment) => assignment.slice(0, assignment.indexOf('='))),
    [
      'VITE_DESK_API_URL',
      'VITE_DESK_SOLANA_CLUSTER',
      'VITE_DESK_SOLANA_RPC_HTTP',
      'VITE_DESK_PROGRAM_ID',
      'VITE_DESK_MARKETPLACE',
    ],
  );
  for (const assignment of publicAssignments) {
    assert.doesNotMatch(assignment, /(ADMIN|KEYPAIR|PASSWORD|SECRET|WEBHOOK)/u);
  }
  assert.match(env, /^RPC_PROVIDER_API_KEY=$/mu);
  assert.match(env, /^RPC_WEBHOOK_SECRET=$/mu);
  assert.match(env, /^SOLANA_ADMIN_KEYPAIR=$/mu);
});

test('open-source license and community docs are present', async () => {
  const license = await read('LICENSE');
  const integrationGuide = await read('docs/marketplace-integration.md');
  const contributing = await read('CONTRIBUTING.md');
  const security = await read('SECURITY.md');

  assert.match(license, /MIT License/u);
  assert.match(integrationGuide, /@desk\/sdk/u);
  assert.match(integrationGuide, /desk-swap-widget/u);
  assert.match(contributing, /pnpm check/u);
  assert.match(security, /Security Policy/u);
});

test('secret-bearing local artifacts are ignored', async () => {
  const gitignore = await read('.gitignore');

  for (const requiredPattern of [
    '.env',
    '.env.*',
    '**/*-keypair.json',
    '.local/',
    '*.pem',
    '*.dump',
  ]) {
    assert.ok(gitignore.includes(requiredPattern), `${requiredPattern} must be ignored`);
  }
  assert.ok(gitignore.includes('!.env.example'), '.env.example must remain tracked');
});

test('Postgres is the only local container and binds to loopback', async () => {
  const compose = await read('docker-compose.yml');

  assert.match(compose, /image: postgres:17\.11-alpine3\.24/u);
  assert.match(compose, /127\.0\.0\.1:\$\{POSTGRES_PORT:-5432\}:5432/u);
  assert.doesNotMatch(compose, /redis|solana-test-validator/iu);
});

test('the scaffold program ID is explicitly marked as non-deployed', async () => {
  const anchorConfig = await read('Anchor.toml');
  const env = await read('.env.example');

  assert.match(anchorConfig, /non-deployed scaffold identifier/u);
  assert.match(env, /non-deployed scaffold ID/u);
  assert.match(env, /^SOLANA_PROGRAM_ID=$/mu);
  assert.match(env, /^VITE_DESK_PROGRAM_ID=$/mu);
});

test('CI keeps install, quality, audit, and secret-scan gates', async () => {
  const workflow = await read('.github/workflows/ci.yml');

  for (const requiredGate of [
    'pnpm install --frozen-lockfile',
    'pnpm format:check',
    'pnpm typecheck',
    'pnpm test',
    'pnpm build',
    'cargo fmt --all -- --check',
    'cargo clippy --workspace',
    'cargo audit',
    'solanafoundation/anchor:v0.32.1',
    'gitleaks/gitleaks-action@v2',
  ]) {
    assert.ok(workflow.includes(requiredGate), `CI must include ${requiredGate}`);
  }
});
