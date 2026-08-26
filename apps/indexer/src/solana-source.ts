import {
  decodeBase58Bytes,
  encodeBase58,
  SolanaAddressSchema,
  U64DecimalStringSchema,
} from '@desk/domain';
import { z } from 'zod';

import {
  attachFinalizedAccountEvidence,
  type FinalizedAccountBatch,
  type FinalizedRawAccount,
} from './account-evidence.js';
import { decodeAnchorEventsFromTransactionLogs } from './anchor-log-decoder.js';
import type { RawProgramEvent } from './decoders.js';
import type { FinalizedEventPage, IndexerChainSource, TransactionPosition } from './worker.js';
import type { ChainCursor } from '@desk/db';

const SignatureSchema = z
  .string()
  .min(64)
  .max(88)
  .refine((value) => {
    try {
      return encodeBase58(decodeBase58Bytes(value, 64)) === value;
    } catch {
      return false;
    }
  });

const RpcEnvelopeSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: z.number(),
    result: z.unknown().optional(),
    error: z
      .object({ code: z.number().int(), message: z.string(), data: z.unknown().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const SignatureInfoSchema = z
  .object({
    signature: SignatureSchema,
    slot: z.number().int().nonnegative().safe(),
    err: z.unknown().nullable(),
    confirmationStatus: z.literal('finalized'),
  })
  .passthrough();

const ParsedTransactionSchema = z
  .object({
    slot: z.number().int().nonnegative().safe(),
    blockTime: z.number().int().safe().nullable().optional(),
    meta: z
      .object({
        err: z.unknown().nullable(),
        logMessages: z.array(z.string()).nullable(),
      })
      .passthrough(),
    transaction: z
      .object({
        signatures: z.array(SignatureSchema).min(1),
        message: z
          .object({
            instructions: z.array(z.object({ programId: SolanaAddressSchema }).passthrough()),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

const RawRpcAccountSchema = z
  .object({
    owner: SolanaAddressSchema,
    executable: z.boolean(),
    data: z.tuple([z.string(), z.literal('base64')]),
  })
  .passthrough();

const RawAccountResponseSchema = z.object({
  context: z.object({ slot: z.number().int().nonnegative().safe() }).passthrough(),
  value: RawRpcAccountSchema.nullable(),
});

const RawMultipleAccountsResponseSchema = z.object({
  context: z.object({ slot: z.number().int().nonnegative().safe() }).passthrough(),
  value: z.array(RawRpcAccountSchema.nullable()),
});

// -32016 means the provider has not reached minContextSlot yet. It is a lag
// condition, not evidence of a bad cursor or malformed account.
const RETRYABLE_RPC_CODES = new Set([-32016, -32005, -32004, -32603]);
const BPF_LOADER_IDS = new Set([
  'BPFLoader1111111111111111111111111111111111',
  'BPFLoader2111111111111111111111111111111111',
  'BPFLoaderUpgradeab1e11111111111111111111111',
  'LoaderV411111111111111111111111111111111111',
]);

export class SolanaRpcRequestError extends Error {
  public readonly retryable: boolean;

  public constructor(message: string, retryable: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SolanaRpcRequestError';
    this.retryable = retryable;
  }
}

export class SolanaCursorGapError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'SolanaCursorGapError';
  }
}

export type SolanaRpcClientOptions = {
  readonly rpcUrl: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
};

function defaultSleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(finish, milliseconds);
    function finish(): void {
      signal?.removeEventListener('abort', abort);
      resolve();
    }
    function abort(): void {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      reject(signal?.reason ?? new Error('RPC retry aborted'));
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function signalIsAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function toRpcSlot(value: string): number {
  const slot = BigInt(U64DecimalStringSchema.parse(value));
  if (slot > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new SolanaRpcRequestError('Solana slot exceeds the JSON-RPC safe integer range', false);
  }
  return Number(slot);
}

export class SolanaRpcClient {
  readonly #rpcUrl: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #signal: AbortSignal | undefined;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #baseBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #sleep: NonNullable<SolanaRpcClientOptions['sleep']>;
  #requestId = 0;

  public constructor(options: SolanaRpcClientOptions) {
    this.#rpcUrl = options.rpcUrl;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#signal = options.signal;
    this.#timeoutMs = options.timeoutMs ?? 8_000;
    this.#maxRetries = options.maxRetries ?? 4;
    this.#baseBackoffMs = options.baseBackoffMs ?? 250;
    this.#maxBackoffMs = options.maxBackoffMs ?? 4_000;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  public async request(method: string, params: readonly unknown[]): Promise<unknown> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt += 1) {
      if (signalIsAborted(this.#signal)) throw this.#signal?.reason;
      const timeout = new AbortController();
      const abortFromParent = (): void => timeout.abort(this.#signal?.reason);
      this.#signal?.addEventListener('abort', abortFromParent, { once: true });
      const timer = setTimeout(
        () => timeout.abort(new Error('Solana RPC request timed out')),
        this.#timeoutMs,
      );
      try {
        const response = await this.#fetch(this.#rpcUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++this.#requestId, method, params }),
          signal: timeout.signal,
        });
        if (!response.ok) {
          throw new SolanaRpcRequestError(
            `Solana RPC HTTP ${response.status}`,
            response.status === 429 || response.status >= 500,
          );
        }
        const envelope = RpcEnvelopeSchema.parse(await response.json());
        if (envelope.error !== undefined) {
          throw new SolanaRpcRequestError(
            `Solana RPC ${method} failed (${envelope.error.code})`,
            RETRYABLE_RPC_CODES.has(envelope.error.code),
          );
        }
        if (!('result' in envelope)) {
          throw new SolanaRpcRequestError(`Solana RPC ${method} omitted result`, false);
        }
        return envelope.result;
      } catch (error) {
        if (signalIsAborted(this.#signal)) throw this.#signal?.reason;
        const retryable =
          error instanceof SolanaRpcRequestError
            ? error.retryable
            : timeout.signal.aborted || error instanceof TypeError;
        lastError =
          error instanceof SolanaRpcRequestError
            ? error
            : new SolanaRpcRequestError(`Solana RPC ${method} transport failed`, retryable, {
                cause: error,
              });
        if (!retryable || attempt === this.#maxRetries) throw lastError;
      } finally {
        clearTimeout(timer);
        this.#signal?.removeEventListener('abort', abortFromParent);
      }
      const backoff = Math.min(this.#baseBackoffMs * 2 ** attempt, this.#maxBackoffMs);
      await this.#sleep(backoff, this.#signal);
    }
    throw lastError;
  }
}

export type SolanaRpcFinalizedSourceOptions = SolanaRpcClientOptions & {
  readonly programId: string;
  readonly clusterGenesisHash: string;
  readonly startSlot: string;
  readonly stream?: string;
  readonly maxPagesPerPoll?: number;
  readonly now?: () => Date;
};

type SignatureInfo = z.infer<typeof SignatureInfoSchema>;

export class SolanaRpcFinalizedSource implements IndexerChainSource {
  readonly #client: SolanaRpcClient;
  readonly #programId: string;
  readonly #clusterGenesisHash: string;
  readonly #startSlot: bigint;
  readonly #stream: string;
  readonly #maxPagesPerPoll: number;
  readonly #now: () => Date;

  public constructor(options: SolanaRpcFinalizedSourceOptions) {
    this.#programId = SolanaAddressSchema.parse(options.programId);
    this.#clusterGenesisHash = SolanaAddressSchema.parse(options.clusterGenesisHash);
    this.#startSlot = BigInt(U64DecimalStringSchema.parse(options.startSlot));
    this.#stream = options.stream ?? `desk-program:${this.#programId}`;
    this.#maxPagesPerPoll = options.maxPagesPerPoll ?? 20;
    if (!Number.isSafeInteger(this.#maxPagesPerPoll) || this.#maxPagesPerPoll < 1) {
      throw new Error('maxPagesPerPoll must be a positive safe integer');
    }
    this.#now = options.now ?? (() => new Date());
    this.#client = new SolanaRpcClient(options);
  }

  public async checkHealth(): Promise<boolean> {
    try {
      const health = await this.#client.request('getHealth', []);
      if (health !== 'ok') return false;
      await this.#assertChainBinding();
      return true;
    } catch {
      return false;
    }
  }

  public async fetchFinalizedEventsAfter(
    cursor: ChainCursor,
    limit: number,
  ): Promise<FinalizedEventPage> {
    if (cursor.stream !== this.#stream) throw new Error('Cursor stream does not match source');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
      throw new Error('Signature page limit must be between 1 and 1000');
    }
    await this.#assertChainBinding();
    const observedFinalizedHead = z
      .number()
      .int()
      .nonnegative()
      .safe()
      .parse(await this.#client.request('getSlot', [{ commitment: 'finalized' }]));
    const newestToOldest = await this.#fetchNewSignatures(cursor, limit);
    // Finality may advance between getSlot and getSignaturesForAddress. Both
    // requests use finalized commitment, so a later signature is authoritative
    // and must not be rejected as an impossible future slot.
    const finalizedHead = newestToOldest.reduce(
      (head, position) => Math.max(head, position.slot),
      observedFinalizedHead,
    );
    const oldestToNewest = [...newestToOldest].reverse();
    const transactions: TransactionPosition[] = oldestToNewest.map(({ signature, slot }) => ({
      signature,
      slot: slot.toString(),
    }));
    const decoded: RawProgramEvent[] = [];
    const observedAt = this.#now().toISOString();
    for (const position of oldestToNewest) {
      if (position.err !== null) continue;
      const transaction = ParsedTransactionSchema.nullable().parse(
        await this.#client.request('getTransaction', [
          position.signature,
          { commitment: 'finalized', encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 },
        ]),
      );
      if (transaction === null) {
        throw new SolanaRpcRequestError(
          `Finalized transaction ${position.signature} is temporarily unavailable`,
          true,
        );
      }
      if (
        transaction.slot !== position.slot ||
        !transaction.transaction.signatures.includes(position.signature)
      ) {
        throw new SolanaRpcRequestError(
          'Transaction response does not match its signature position',
          false,
        );
      }
      if (transaction.meta.err !== null) continue;
      if (transaction.meta.logMessages === null) {
        throw new SolanaRpcRequestError(
          `Finalized transaction ${position.signature} omitted log metadata`,
          true,
        );
      }
      decoded.push(
        ...decodeAnchorEventsFromTransactionLogs({
          programId: this.#programId,
          txSignature: position.signature,
          slot: position.slot.toString(),
          outerProgramIds: transaction.transaction.message.instructions.map(
            ({ programId }) => programId,
          ),
          logMessages: transaction.meta.logMessages,
          observedAt,
        }),
      );
    }
    const events = await attachFinalizedAccountEvidence(
      decoded,
      this.#programId,
      (addresses, minContextSlot) => this.#fetchEvidenceAccounts(addresses, minContextSlot),
    );
    const newest = newestToOldest[0];
    return {
      events,
      transactions,
      nextCursor:
        newest === undefined
          ? { ...cursor }
          : {
              stream: this.#stream,
              lastFinalizedSlot: newest.slot.toString(),
              lastSignature: newest.signature,
            },
      finalizedHeadSlot: finalizedHead.toString(),
    };
  }

  async #assertChainBinding(): Promise<void> {
    const [genesisResult, programResult] = await Promise.all([
      this.#client.request('getGenesisHash', []),
      this.#client.request('getAccountInfo', [
        this.#programId,
        { commitment: 'finalized', encoding: 'base64' },
      ]),
    ]);
    if (z.string().parse(genesisResult) !== this.#clusterGenesisHash) {
      throw new SolanaRpcRequestError(
        'Solana RPC genesis hash does not match indexer config',
        false,
      );
    }
    const program = RawAccountResponseSchema.parse(programResult).value;
    if (program === null || !program.executable || !BPF_LOADER_IDS.has(program.owner)) {
      throw new SolanaRpcRequestError('Configured settlement program is not executable', false);
    }
  }

  async #fetchNewSignatures(cursor: ChainCursor, limit: number): Promise<readonly SignatureInfo[]> {
    const found: SignatureInfo[] = [];
    const seen = new Set<string>();
    let before: string | undefined;
    let previousSlot: number | undefined;
    let boundaryReached = false;
    for (let pageNumber = 0; pageNumber < this.#maxPagesPerPoll; pageNumber += 1) {
      const configuration = {
        commitment: 'finalized' as const,
        limit,
        ...(before === undefined ? {} : { before }),
      };
      const page = z
        .array(SignatureInfoSchema)
        .parse(
          await this.#client.request('getSignaturesForAddress', [this.#programId, configuration]),
        );
      if (page.length > limit) {
        throw new SolanaRpcRequestError('RPC signature page exceeded the requested limit', false);
      }
      if (page.length === 0) {
        if (cursor.lastSignature !== null) {
          throw new SolanaCursorGapError('Stored transaction cursor is absent from RPC history');
        }
        await this.#assertBootstrapHistoryAvailable();
        boundaryReached = true;
        break;
      }
      for (const position of page) {
        if (previousSlot !== undefined && position.slot > previousSlot) {
          throw new SolanaRpcRequestError('RPC signature order is not newest-to-oldest', false);
        }
        previousSlot = position.slot;
        if (seen.has(position.signature)) {
          throw new SolanaRpcRequestError('RPC signature pagination repeated a transaction', false);
        }
        seen.add(position.signature);
        if (cursor.lastSignature !== null && position.signature === cursor.lastSignature) {
          boundaryReached = true;
          break;
        }
        if (
          cursor.lastSignature !== null &&
          BigInt(position.slot) < BigInt(cursor.lastFinalizedSlot)
        ) {
          throw new SolanaCursorGapError('RPC crossed the cursor slot without its exact signature');
        }
        if (cursor.lastSignature === null && BigInt(position.slot) < this.#startSlot) {
          boundaryReached = true;
          break;
        }
        found.push(position);
      }
      if (boundaryReached) break;
      before = page.at(-1)!.signature;
      if (page.length < limit) {
        if (cursor.lastSignature !== null) {
          throw new SolanaCursorGapError('Stored transaction cursor is absent from RPC history');
        }
        await this.#assertBootstrapHistoryAvailable();
        boundaryReached = true;
        break;
      }
    }
    if (!boundaryReached) {
      throw new SolanaCursorGapError(
        'Finalized gap exceeds maxPagesPerPoll; cursor was not advanced',
      );
    }
    return found;
  }

  async #assertBootstrapHistoryAvailable(): Promise<void> {
    // A short address-history page is ambiguous: it can mean either that the
    // program has no older transactions or that the RPC node pruned them. The
    // indexer may bootstrap only when the node proves it still retains the
    // configured inclusive start boundary.
    const [minimumLedgerSlotResult, firstAvailableBlockResult] = await Promise.all([
      this.#client.request('minimumLedgerSlot', []),
      this.#client.request('getFirstAvailableBlock', []),
    ]);
    const slotSchema = z.number().int().nonnegative().safe();
    const minimumLedgerSlot = BigInt(slotSchema.parse(minimumLedgerSlotResult));
    const firstAvailableBlock = BigInt(slotSchema.parse(firstAvailableBlockResult));
    if (minimumLedgerSlot > this.#startSlot || firstAvailableBlock > this.#startSlot) {
      throw new SolanaCursorGapError(
        'RPC history does not retain the configured INDEXER_START_SLOT; cursor was not advanced',
      );
    }
  }

  async #fetchEvidenceAccounts(
    addresses: readonly string[],
    minContextSlot: string,
  ): Promise<FinalizedAccountBatch> {
    const accounts = new Map<string, FinalizedRawAccount | null>();
    let minimumResponseSlot: bigint | null = null;
    for (let offset = 0; offset < addresses.length; offset += 100) {
      const chunk = addresses.slice(offset, offset + 100);
      const response = RawMultipleAccountsResponseSchema.parse(
        await this.#client.request('getMultipleAccounts', [
          chunk,
          {
            commitment: 'finalized',
            encoding: 'base64',
            minContextSlot: toRpcSlot(minContextSlot),
          },
        ]),
      );
      if (response.value.length !== chunk.length) {
        throw new SolanaRpcRequestError('Evidence account response length mismatch', false);
      }
      minimumResponseSlot =
        minimumResponseSlot === null || BigInt(response.context.slot) < minimumResponseSlot
          ? BigInt(response.context.slot)
          : minimumResponseSlot;
      chunk.forEach((address, index) => {
        const account = response.value[index];
        accounts.set(
          address,
          account === null || account === undefined
            ? null
            : {
                owner: account.owner,
                executable: account.executable,
                dataBase64: account.data[0],
              },
        );
      });
    }
    return { slot: (minimumResponseSlot ?? BigInt(minContextSlot)).toString(), accounts };
  }
}
