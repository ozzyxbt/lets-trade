import { describe, expect, it } from 'vitest';

import {
  findPublicSecretNames,
  parseExtensionBuildEnvironment,
  parseServerEnvironment,
} from './index.js';

const address = '11111111111111111111111111111111';

function validServerEnvironment(): Record<string, string> {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'debug',
    PORT: '8787',
    DATABASE_URL: 'postgresql://desk:desk@127.0.0.1:5432/desk',
    SOLANA_CLUSTER: 'localnet',
    SOLANA_RPC_HTTP: 'http://127.0.0.1:8899',
    SOLANA_RPC_WS: 'ws://127.0.0.1:8900',
    SOLANA_GENESIS_HASH: address,
    SOLANA_PROGRAM_ID: address,
    SOLANA_USDC_MINT: address,
    SOLANA_COMMITMENT: 'confirmed',
    SOLANA_FINALITY: 'finalized',
    API_PUBLIC_URL: 'http://127.0.0.1:8787',
    EXTENSION_ALLOWED_ORIGINS: 'chrome-extension://abcdefghijklmnop',
    ENABLE_BROWSER_NOTIFICATIONS: 'false',
    MAX_GIVE_NFTS: '4',
    MAX_OFFER_TTL_SECONDS: '259200',
    RATE_LIMIT_OFFERS_PER_IP_HOUR: '120',
    RATE_LIMIT_OFFERS_PER_MAKER_HOUR: '30',
    RATE_LIMIT_OFFERS_PER_ASSET_HOUR: '300',
    RATE_LIMIT_OFFERS_PER_MAKER_ASSET_HOUR: '10',
  };
}

describe('environment validation', () => {
  it('normalizes exact numeric and origin boundaries', () => {
    expect(parseServerEnvironment(validServerEnvironment())).toMatchObject({
      PORT: 8787,
      MAX_GIVE_NFTS: 4,
      ENABLE_BROWSER_NOTIFICATIONS: false,
      EXTENSION_ALLOWED_ORIGINS: ['chrome-extension://abcdefghijklmnop'],
    });
  });

  it('rejects unsafe production finality and malformed integer coercions', () => {
    expect(() =>
      parseServerEnvironment({
        ...validServerEnvironment(),
        NODE_ENV: 'production',
        SOLANA_FINALITY: 'confirmed',
        MAX_GIVE_NFTS: '4.5',
      }),
    ).toThrow();
  });

  it('fails builds when a secret-like name has a public prefix', () => {
    expect(
      findPublicSecretNames({
        WXT_PUBLIC_API_URL: 'https://api.example',
        WXT_PUBLIC_RPC_WEBHOOK_SECRET: 'do-not-bundle',
      }),
    ).toEqual(['WXT_PUBLIC_RPC_WEBHOOK_SECRET']);

    expect(() =>
      parseExtensionBuildEnvironment({
        WXT_PUBLIC_API_URL: 'https://api.example',
        WXT_PUBLIC_SOLANA_CLUSTER: 'devnet',
        WXT_PUBLIC_SOLANA_RPC_HTTP: 'https://rpc.example',
        WXT_PUBLIC_PROGRAM_ID: address,
        WXT_PUBLIC_ADMIN_KEYPAIR: '/tmp/key.json',
      }),
    ).toThrow(/public secret-like/);
  });
});
