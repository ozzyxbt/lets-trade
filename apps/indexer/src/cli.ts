import { pathToFileURL } from 'node:url';

import { PostgresDeskRepository } from '@desk/db';

import { loadIndexerRuntimeConfig } from './config.js';
import { SolanaRpcFinalizedSource, SolanaRpcRequestError } from './solana-source.js';
import { IndexerWorker, runIndexerLoop } from './worker.js';

type LogFields = Readonly<Record<string, boolean | number | string | null>>;

function writeLog(level: 'error' | 'info', event: string, fields: LogFields = {}): void {
  const line = `${JSON.stringify({ level, event, ...fields })}\n`;
  (level === 'error' ? process.stderr : process.stdout).write(line);
}

export async function startIndexer(environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = loadIndexerRuntimeConfig(environment);
  const abort = new AbortController();
  const requestShutdown = (): void => abort.abort(new Error('Indexer shutdown requested'));
  process.once('SIGINT', requestShutdown);
  process.once('SIGTERM', requestShutdown);

  const repository = new PostgresDeskRepository(config.databaseUrl);
  const source = new SolanaRpcFinalizedSource({
    rpcUrl: config.rpcUrl,
    programId: config.programId,
    clusterGenesisHash: config.clusterGenesisHash,
    startSlot: config.startSlot,
    maxPagesPerPoll: config.maxPagesPerPoll,
    timeoutMs: config.rpcTimeoutMs,
    maxRetries: config.rpcMaxRetries,
    baseBackoffMs: config.rpcBaseBackoffMs,
    maxBackoffMs: config.rpcMaxBackoffMs,
    signal: abort.signal,
  });
  const worker = new IndexerWorker({
    repository,
    source,
    programId: config.programId,
    pageSize: config.signaturePageSize,
  });

  try {
    const [databaseReady, rpcReady] = await Promise.all([
      repository.checkHealth(),
      source.checkHealth(),
    ]);
    if (!databaseReady) throw new Error('Indexer database is unavailable');
    if (!rpcReady) throw new Error('Solana RPC chain/program binding failed');
    writeLog('info', 'indexer_started', {
      programId: config.programId,
      finality: config.finality,
      startSlot: config.startSlot,
    });

    await runIndexerLoop(worker, {
      signal: abort.signal,
      intervalMs: config.pollIntervalMs,
      errorBackoffMs: config.errorBackoffMs,
      onIteration: ({ cursor, finalizedHeadSlot, results }) => {
        writeLog('info', 'finalized_page_applied', {
          cursorSlot: cursor.lastFinalizedSlot,
          cursorSignature: cursor.lastSignature,
          finalizedHeadSlot,
          eventCount: results.length,
        });
      },
      onError: (error) => {
        const retryable = error instanceof SolanaRpcRequestError && error.retryable;
        writeLog('error', 'indexer_iteration_failed', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
          message: error instanceof Error ? error.message : 'Unknown indexer error',
          retryable,
        });
        return retryable ? 'retry' : 'throw';
      },
    });
  } finally {
    process.removeListener('SIGINT', requestShutdown);
    process.removeListener('SIGTERM', requestShutdown);
    await repository.close();
    writeLog('info', 'indexer_stopped');
  }
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  void startIndexer().catch((error: unknown) => {
    writeLog('error', 'indexer_fatal', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
      message: error instanceof Error ? error.message : 'Indexer startup failed',
    });
    process.exitCode = 1;
  });
}
