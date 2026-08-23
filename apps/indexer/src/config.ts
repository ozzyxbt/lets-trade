import { SolanaAddressSchema, U64DecimalStringSchema } from '@desk/domain';
import { z } from 'zod';

const HttpUrlSchema = z
  .string()
  .url()
  .superRefine((value, context) => {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Expected an HTTP(S) URL' });
    }
    if (url.username.length > 0 || url.password.length > 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'RPC URL credentials are not supported',
      });
    }
  });

const DatabaseUrlSchema = z
  .string()
  .url()
  .superRefine((value, context) => {
    const protocol = new URL(value).protocol;
    if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Expected a PostgreSQL URL' });
    }
  });

function integerEnvironment(
  value: string | undefined,
  fallback: string,
  minimum: number,
  maximum: number,
): number {
  return z
    .string()
    .regex(/^(?:0|[1-9][0-9]*)$/)
    .transform((input) => Number.parseInt(input, 10))
    .pipe(z.number().int().safe().min(minimum).max(maximum))
    .parse(value ?? fallback);
}

function required(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name];
  if (value === undefined || value.length === 0) throw new Error(`${name} is required`);
  return value;
}

export type IndexerRuntimeConfig = {
  readonly databaseUrl: string;
  readonly rpcUrl: string;
  readonly programId: string;
  readonly clusterGenesisHash: string;
  readonly finality: 'finalized';
  readonly startSlot: string;
  readonly pollIntervalMs: number;
  readonly errorBackoffMs: number;
  readonly signaturePageSize: number;
  readonly maxPagesPerPoll: number;
  readonly rpcTimeoutMs: number;
  readonly rpcMaxRetries: number;
  readonly rpcBaseBackoffMs: number;
  readonly rpcMaxBackoffMs: number;
};

/** Loads only explicit chain identity and bounded operational settings. */
export function loadIndexerRuntimeConfig(environment: NodeJS.ProcessEnv): IndexerRuntimeConfig {
  const rpcBaseBackoffMs = integerEnvironment(environment.SOLANA_RPC_BACKOFF_MS, '250', 1, 60_000);
  const rpcMaxBackoffMs = integerEnvironment(
    environment.SOLANA_RPC_MAX_BACKOFF_MS,
    '4000',
    1,
    300_000,
  );
  if (rpcMaxBackoffMs < rpcBaseBackoffMs) {
    throw new Error('SOLANA_RPC_MAX_BACKOFF_MS must be at least SOLANA_RPC_BACKOFF_MS');
  }

  const startSlot = U64DecimalStringSchema.parse(required(environment, 'INDEXER_START_SLOT'));
  if (BigInt(startSlot) > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('INDEXER_START_SLOT exceeds the Solana JSON-RPC safe integer range');
  }

  return {
    databaseUrl: DatabaseUrlSchema.parse(required(environment, 'DATABASE_URL')),
    rpcUrl: HttpUrlSchema.parse(required(environment, 'SOLANA_RPC_HTTP')),
    programId: SolanaAddressSchema.parse(required(environment, 'SOLANA_PROGRAM_ID')),
    clusterGenesisHash: SolanaAddressSchema.parse(required(environment, 'SOLANA_GENESIS_HASH')),
    finality: z.literal('finalized').parse(required(environment, 'SOLANA_FINALITY')),
    startSlot,
    pollIntervalMs: integerEnvironment(environment.INDEXER_POLL_INTERVAL_MS, '1000', 0, 300_000),
    errorBackoffMs: integerEnvironment(environment.INDEXER_ERROR_BACKOFF_MS, '5000', 1, 300_000),
    signaturePageSize: integerEnvironment(environment.INDEXER_SIGNATURE_PAGE_SIZE, '100', 1, 1_000),
    maxPagesPerPoll: integerEnvironment(environment.INDEXER_MAX_PAGES_PER_POLL, '20', 1, 10_000),
    rpcTimeoutMs: integerEnvironment(environment.SOLANA_RPC_TIMEOUT_MS, '8000', 100, 120_000),
    rpcMaxRetries: integerEnvironment(environment.SOLANA_RPC_MAX_RETRIES, '4', 0, 10),
    rpcBaseBackoffMs,
    rpcMaxBackoffMs,
  };
}
