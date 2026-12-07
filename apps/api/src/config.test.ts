import { describe, expect, it } from 'vitest';

import { CLASSIC_SPL_TOKEN_PROGRAM_ID, loadApiRuntimeConfig } from './config.js';

const environment = {
  SOLANA_CLUSTER: 'localnet',
  SOLANA_GENESIS_HASH: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
  SOLANA_PROGRAM_ID: '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
  SOLANA_USDC_MINT: 'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8',
} satisfies NodeJS.ProcessEnv;

describe('API runtime config', () => {
  it('defaults to the only token program implemented by the V1 handler', () => {
    const config = loadApiRuntimeConfig(environment);
    expect(config.allowedTokenPrograms).toEqual([CLASSIC_SPL_TOKEN_PROGRAM_ID]);
    expect(config.maxGiveNfts).toBe(2);
  });

  it('fails startup above the retained P0 packet-safe basket bound', () => {
    expect(() => loadApiRuntimeConfig({ ...environment, MAX_GIVE_NFTS: '3' })).toThrow();
  });

  it('loads marketplace CORS origins from ALLOWED_ORIGINS', () => {
    const config = loadApiRuntimeConfig({
      ...environment,
      ALLOWED_ORIGINS: 'https://cards.example, http://localhost:5173',
    });
    expect(config.allowedOrigins).toEqual(['https://cards.example', 'http://localhost:5173']);
  });

  it('fails startup if Token-2022 is enabled before its settlement capability ships', () => {
    expect(() =>
      loadApiRuntimeConfig({
        ...environment,
        SOLANA_ALLOWED_TOKEN_PROGRAMS: 'TokenzQdYhjkVh3gfrwWo5Qbqk1sL4u2N5Kz9p1sT2022',
      }),
    ).toThrow();
  });
});
