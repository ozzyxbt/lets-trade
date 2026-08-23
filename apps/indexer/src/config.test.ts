import { describe, expect, it } from 'vitest';

import { loadIndexerRuntimeConfig } from './config.js';

const VALID_ENVIRONMENT: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgresql://desk:desk@127.0.0.1:5432/desk',
  SOLANA_RPC_HTTP: 'https://rpc.example.test',
  SOLANA_PROGRAM_ID: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
  SOLANA_GENESIS_HASH: '11111111111111111111111111111111',
  SOLANA_FINALITY: 'finalized',
  INDEXER_START_SLOT: '42',
};

describe('indexer runtime configuration', () => {
  it('loads explicit chain identity and bounded operational defaults', () => {
    expect(loadIndexerRuntimeConfig(VALID_ENVIRONMENT)).toEqual({
      databaseUrl: 'postgresql://desk:desk@127.0.0.1:5432/desk',
      rpcUrl: 'https://rpc.example.test',
      programId: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
      clusterGenesisHash: '11111111111111111111111111111111',
      finality: 'finalized',
      startSlot: '42',
      pollIntervalMs: 1_000,
      errorBackoffMs: 5_000,
      signaturePageSize: 100,
      maxPagesPerPoll: 20,
      rpcTimeoutMs: 8_000,
      rpcMaxRetries: 4,
      rpcBaseBackoffMs: 250,
      rpcMaxBackoffMs: 4_000,
    });
  });

  it('refuses a non-finalized mode and unsafe or ambiguous chain settings', () => {
    expect(() =>
      loadIndexerRuntimeConfig({ ...VALID_ENVIRONMENT, SOLANA_FINALITY: 'confirmed' }),
    ).toThrow();
    expect(() =>
      loadIndexerRuntimeConfig({
        ...VALID_ENVIRONMENT,
        INDEXER_START_SLOT: (BigInt(Number.MAX_SAFE_INTEGER) + 1n).toString(),
      }),
    ).toThrow('safe integer range');
    expect(() =>
      loadIndexerRuntimeConfig({
        ...VALID_ENVIRONMENT,
        SOLANA_RPC_HTTP: 'https://user:secret@rpc.example.test',
      }),
    ).toThrow();
    expect(() =>
      loadIndexerRuntimeConfig({ ...VALID_ENVIRONMENT, SOLANA_RPC_HTTP: 'wss://rpc.example.test' }),
    ).toThrow();
  });

  it('rejects missing identity and inconsistent retry bounds', () => {
    const missingProgram = { ...VALID_ENVIRONMENT };
    delete missingProgram.SOLANA_PROGRAM_ID;
    expect(() => loadIndexerRuntimeConfig(missingProgram)).toThrow('SOLANA_PROGRAM_ID is required');
    expect(() =>
      loadIndexerRuntimeConfig({
        ...VALID_ENVIRONMENT,
        SOLANA_RPC_BACKOFF_MS: '5000',
        SOLANA_RPC_MAX_BACKOFF_MS: '1000',
      }),
    ).toThrow('must be at least');
  });
});
