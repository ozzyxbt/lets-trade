import { describe, expect, it } from 'vitest';

import {
  findPublicSecretNames,
  parsePublicEmbedEnvironment,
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
    ALLOWED_ORIGINS: 'https://cards.example,http://127.0.0.1:5173',
    MAX_GIVE_NFTS: '2',
    MAX_OFFER_TTL_SECONDS: '259200',
    RATE_LIMIT_OFFERS_PER_IP_HOUR: '120',
    RATE_LIMIT_OFFERS_PER_MAKER_HOUR: '30',
    RATE_LIMIT_OFFERS_PER_ASSET_HOUR: '300',
    RATE_LIMIT_OFFERS_PER_MAKER_ASSET_HOUR: '10',
  };
}

describe('environment validation', () => {
  it('normalizes exact numeric and marketplace origin boundaries', () => {
    expect(parseServerEnvironment(validServerEnvironment())).toMatchObject({
      PORT: 8787,
      MAX_GIVE_NFTS: 2,
      ALLOWED_ORIGINS: ['https://cards.example', 'http://127.0.0.1:5173'],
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

  it('fails builds when a secret-like name has a public embed prefix', () => {
    expect(
      findPublicSecretNames({
        VITE_DESK_API_URL: 'https://api.example',
        VITE_DESK_RPC_WEBHOOK_SECRET: 'do-not-bundle',
        NEXT_PUBLIC_DESK_ADMIN_KEYPAIR: '/tmp/key.json',
      }),
    ).toEqual(['VITE_DESK_RPC_WEBHOOK_SECRET', 'NEXT_PUBLIC_DESK_ADMIN_KEYPAIR']);

    expect(() =>
      parsePublicEmbedEnvironment({
        VITE_DESK_API_URL: 'https://api.example',
        VITE_DESK_SOLANA_CLUSTER: 'devnet',
        VITE_DESK_SOLANA_RPC_HTTP: 'https://rpc.example',
        VITE_DESK_PROGRAM_ID: address,
        VITE_DESK_ADMIN_KEYPAIR: '/tmp/key.json',
      }),
    ).toThrow(/public secret-like/);
  });
});
