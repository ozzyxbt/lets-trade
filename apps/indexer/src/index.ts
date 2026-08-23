export * from './account-evidence.js';
export * from './anchor-log-decoder.js';
export * from './config.js';
export * from './decoders.js';
export * from './reconcile.js';
export * from './solana-source.js';
export * from './worker.js';

export const INDEXER_PACKAGE_NAME = '@desk/indexer' as const;

export type IndexerCheckpoint = {
  readonly signature: string;
  readonly slot: bigint;
};
