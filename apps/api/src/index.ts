import { pathToFileURL } from 'node:url';

import { PostgresDeskRepository } from '@desk/db';

import {
  FailClosedOfferChainValidator,
  SolanaRpcOfferChainValidator,
  type OfferChainValidator,
} from './chain-validator.js';
import { loadApiRuntimeConfig } from './config.js';
import { buildApiServer } from './server.js';

export * from './chain-validator.js';
export * from './config.js';
export * from './errors.js';
export * from './offer-service.js';
export * from './route-schemas.js';
export * from './schemas.js';
export * from './server.js';

export const API_PACKAGE_NAME = '@desk/api' as const;
export const DEFAULT_API_PORT = 8787;

export type ApiHealth = { readonly status: 'ok' };

async function start(): Promise<void> {
  const config = loadApiRuntimeConfig(process.env);
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl.length === 0) {
    throw new Error('DATABASE_URL is required');
  }
  const repository = new PostgresDeskRepository(databaseUrl);
  const rpcUrl = process.env.SOLANA_RPC_HTTP;
  let validator: OfferChainValidator = new FailClosedOfferChainValidator();
  if (rpcUrl !== undefined && rpcUrl.length > 0) {
    validator = new SolanaRpcOfferChainValidator({
      rpcUrl,
      programId: config.programId,
      clusterGenesisHash: config.clusterGenesisHash,
      usdcMint: config.usdcMint,
      maxGiveNfts: config.maxGiveNfts,
      allowedTokenPrograms: config.allowedTokenPrograms,
    });
  }

  const server = buildApiServer({ repository, validator, config });
  server.addHook('onClose', async () => repository.close());
  const port = Number.parseInt(process.env.PORT ?? DEFAULT_API_PORT.toString(), 10);
  const host = process.env.API_HOST ?? '127.0.0.1';
  await server.listen({ port, host });

  const shutdown = async (): Promise<void> => {
    await server.close();
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  void start().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'API startup failed');
    process.exitCode = 1;
  });
}
