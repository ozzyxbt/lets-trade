import assert from 'node:assert/strict';
import test from 'node:test';

import { parseExtensionEndpoint } from './extension-endpoint.mjs';

test('preserves API prefixes and RPC project paths while limiting permissions to origins', () => {
  for (const [name, endpoint, origin] of [
    ['WXT_PUBLIC_API_URL', 'https://api.example/desk/', 'https://api.example'],
    ['WXT_PUBLIC_SOLANA_RPC_HTTP', 'https://rpc.example/project-id', 'https://rpc.example'],
    [
      'WXT_PUBLIC_SOLANA_RPC_HTTP',
      'https://rpc.example:9443/project%2Fid',
      'https://rpc.example:9443',
    ],
  ]) {
    assert.deepEqual(parseExtensionEndpoint(name, endpoint, 'devnet'), { endpoint, origin });
  }
});

test('preserves local HTTP endpoint ports and paths', () => {
  assert.deepEqual(
    parseExtensionEndpoint('WXT_PUBLIC_API_URL', 'http://127.0.0.1:8787/desk', 'localnet'),
    { endpoint: 'http://127.0.0.1:8787/desk', origin: 'http://127.0.0.1:8787' },
  );
});

test('requires HTTPS for devnet and HTTP(S) for localnet', () => {
  assert.throws(
    () => parseExtensionEndpoint('WXT_PUBLIC_API_URL', 'http://api.example/desk', 'devnet'),
    /must use HTTPS/,
  );
  assert.throws(
    () => parseExtensionEndpoint('WXT_PUBLIC_API_URL', 'file:///desk', 'localnet'),
    /must use HTTP\(S\)/,
  );
});

test('rejects credential-bearing and ambiguous public endpoints', () => {
  for (const endpoint of [
    undefined,
    '',
    'not a URL',
    'https://user:password@api.example/desk',
    'https://*.example/desk',
    'https://api.example/desk?key=secret',
    'https://api.example/desk#fragment',
  ]) {
    assert.throws(() => parseExtensionEndpoint('WXT_PUBLIC_API_URL', endpoint, 'devnet'));
  }
});
