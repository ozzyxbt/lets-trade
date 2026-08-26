import { MemoryDeskRepository, type ChainCursor } from '@desk/db';
import { encodeBase58 } from '@desk/domain';
import { describe, expect, it } from 'vitest';

import {
  SolanaCursorGapError,
  SolanaRpcClient,
  SolanaRpcFinalizedSource,
} from './solana-source.js';
import type { SolanaRpcRequestError } from './solana-source.js';
import { IndexerWorker } from './worker.js';

const PROGRAM_ID = encodeBase58(new Uint8Array(32).fill(2));
const GENESIS_HASH = encodeBase58(new Uint8Array(32).fill(3));
const LOADER_ID = 'BPFLoaderUpgradeab1e11111111111111111111111';
const STREAM = `desk-program:${PROGRAM_ID}`;

type RpcCall = {
  readonly id: number;
  readonly method: string;
  readonly params: readonly unknown[];
};

type RpcHandler = (call: RpcCall) => Promise<unknown> | unknown;

function signature(fill: number): string {
  return encodeBase58(new Uint8Array(64).fill(fill));
}

function failedSignature(signatureValue: string, slot: number) {
  return {
    signature: signatureValue,
    slot,
    err: { InstructionError: [0, 'Custom'] },
    confirmationStatus: 'finalized',
  } as const;
}

function parseRpcCall(body: BodyInit | null | undefined): RpcCall {
  if (typeof body !== 'string') throw new Error('Expected a JSON-RPC string body');
  const parsed: unknown = JSON.parse(body);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('id' in parsed) ||
    !('method' in parsed) ||
    !('params' in parsed) ||
    typeof parsed.id !== 'number' ||
    typeof parsed.method !== 'string' ||
    !Array.isArray(parsed.params)
  ) {
    throw new Error('Malformed test JSON-RPC request');
  }
  return { id: parsed.id, method: parsed.method, params: parsed.params };
}

function createRpcFetch(handler: RpcHandler): {
  readonly calls: RpcCall[];
  readonly fetch: typeof globalThis.fetch;
} {
  const calls: RpcCall[] = [];
  const fetchImplementation: typeof globalThis.fetch = async (_input, init) => {
    const call = parseRpcCall(init?.body);
    calls.push(call);
    const result = await handler(call);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: call.id, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { calls, fetch: fetchImplementation };
}

function createBoundRpcFetch(
  handler: RpcHandler,
  finalizedHead = 100,
  historyFloor = 0,
): ReturnType<typeof createRpcFetch> {
  return createRpcFetch((call) => {
    switch (call.method) {
      case 'getGenesisHash':
        return GENESIS_HASH;
      case 'getAccountInfo':
        return {
          context: { slot: finalizedHead },
          value: {
            owner: LOADER_ID,
            executable: true,
            data: ['', 'base64'],
          },
        };
      case 'getSlot':
        return finalizedHead;
      case 'minimumLedgerSlot':
      case 'getFirstAvailableBlock':
        return historyFloor;
      default:
        return handler(call);
    }
  });
}

function source(fetchImplementation: typeof globalThis.fetch, maxPagesPerPoll = 4) {
  return new SolanaRpcFinalizedSource({
    rpcUrl: 'https://rpc.example.test',
    fetch: fetchImplementation,
    programId: PROGRAM_ID,
    clusterGenesisHash: GENESIS_HASH,
    startSlot: '1',
    maxPagesPerPoll,
    maxRetries: 0,
    now: () => new Date('2026-08-24T00:00:00.000Z'),
  });
}

describe('SolanaRpcFinalizedSource cursor recovery', () => {
  it('paginates to an exact cursor and preserves opaque same-slot RPC order across restart', async () => {
    const newest = signature(9);
    const cursorSignature = signature(8);
    const lexical = [signature(4), signature(5)].sort();
    const newerSameSlot = lexical[0]!;
    const olderSameSlot = lexical[1]!;
    const firstPage = [failedSignature(newest, 51), failedSignature(newerSameSlot, 50)];
    const secondPage = [failedSignature(olderSameSlot, 50), failedSignature(cursorSignature, 50)];
    const rpc = createBoundRpcFetch((call) => {
      if (call.method !== 'getSignaturesForAddress') {
        throw new Error(`Unexpected RPC method ${call.method}`);
      }
      const configuration = call.params[1] as { readonly before?: string };
      return configuration.before === undefined ? firstPage : secondPage;
    }, 50);
    const cursor: ChainCursor = {
      stream: STREAM,
      lastFinalizedSlot: '50',
      lastSignature: cursorSignature,
    };
    const finalizedSource = source(rpc.fetch);

    const first = await finalizedSource.fetchFinalizedEventsAfter(cursor, 2);
    expect(first.transactions).toEqual([
      { signature: olderSameSlot, slot: '50' },
      { signature: newerSameSlot, slot: '50' },
      { signature: newest, slot: '51' },
    ]);
    expect(olderSameSlot.localeCompare(newerSameSlot)).toBeGreaterThan(0);
    expect(first.nextCursor).toEqual({
      stream: STREAM,
      lastFinalizedSlot: '51',
      lastSignature: newest,
    });
    // getSlot may race one finalized slot behind the signature query.
    expect(first.finalizedHeadSlot).toBe('51');

    const restarted = await finalizedSource.fetchFinalizedEventsAfter(first.nextCursor, 2);
    expect(restarted.transactions).toEqual([]);
    expect(restarted.nextCursor).toEqual(first.nextCursor);

    const signatureCalls = rpc.calls.filter(({ method }) => method === 'getSignaturesForAddress');
    expect(signatureCalls).toHaveLength(3);
    expect(signatureCalls[1]?.params[1]).toMatchObject({ before: newerSameSlot });
  });

  it('halts on an exact-cursor gap instead of guessing chronology from slots or signatures', async () => {
    const missingCursor: ChainCursor = {
      stream: STREAM,
      lastFinalizedSlot: '42',
      lastSignature: signature(20),
    };
    const rpc = createBoundRpcFetch((call) => {
      if (call.method !== 'getSignaturesForAddress') {
        throw new Error(`Unexpected RPC method ${call.method}`);
      }
      return [
        failedSignature(signature(21), 43),
        failedSignature(signature(22), 42),
        failedSignature(signature(23), 41),
      ];
    });

    await expect(source(rpc.fetch).fetchFinalizedEventsAfter(missingCursor, 3)).rejects.toThrow(
      SolanaCursorGapError,
    );
  });

  it('halts when the bounded pagination window cannot reach its cursor', async () => {
    const cursor: ChainCursor = {
      stream: STREAM,
      lastFinalizedSlot: '1',
      lastSignature: signature(30),
    };
    const rpc = createBoundRpcFetch((call) => {
      if (call.method !== 'getSignaturesForAddress') {
        throw new Error(`Unexpected RPC method ${call.method}`);
      }
      return [failedSignature(signature(31), 3), failedSignature(signature(32), 2)];
    });

    await expect(source(rpc.fetch, 1).fetchFinalizedEventsAfter(cursor, 2)).rejects.toThrow(
      'Finalized gap exceeds maxPagesPerPoll',
    );
  });

  it('halts bootstrap when a pruned RPC cannot prove the configured start-slot history', async () => {
    const rpc = createBoundRpcFetch(
      (call) => {
        if (call.method !== 'getSignaturesForAddress') {
          throw new Error(`Unexpected RPC method ${call.method}`);
        }
        return [failedSignature(signature(33), 3)];
      },
      3,
      2,
    );

    await expect(
      source(rpc.fetch).fetchFinalizedEventsAfter(
        { stream: STREAM, lastFinalizedSlot: '0', lastSignature: null },
        2,
      ),
    ).rejects.toThrow('RPC history does not retain the configured INDEXER_START_SLOT');
  });

  it('also rejects an empty bootstrap page from a pruned RPC', async () => {
    const rpc = createBoundRpcFetch(
      (call) => {
        if (call.method !== 'getSignaturesForAddress') {
          throw new Error(`Unexpected RPC method ${call.method}`);
        }
        return [];
      },
      3,
      2,
    );

    await expect(
      source(rpc.fetch).fetchFinalizedEventsAfter(
        { stream: STREAM, lastFinalizedSlot: '0', lastSignature: null },
        2,
      ),
    ).rejects.toThrow('RPC history does not retain the configured INDEXER_START_SLOT');
  });

  it('accepts a short bootstrap page only when the RPC retains the start-slot boundary', async () => {
    const transactionSignature = signature(34);
    const rpc = createBoundRpcFetch(
      (call) => {
        if (call.method === 'getSignaturesForAddress') {
          return [failedSignature(transactionSignature, 3)];
        }
        throw new Error(`Unexpected RPC method ${call.method}`);
      },
      3,
      1,
    );

    await expect(
      source(rpc.fetch).fetchFinalizedEventsAfter(
        { stream: STREAM, lastFinalizedSlot: '0', lastSignature: null },
        2,
      ),
    ).resolves.toMatchObject({
      transactions: [{ signature: transactionSignature, slot: '3' }],
      nextCursor: { lastFinalizedSlot: '3', lastSignature: transactionSignature },
    });
  });

  it('does not advance the repository cursor when finalized transaction logs are malformed', async () => {
    const transactionSignature = signature(40);
    const rpc = createBoundRpcFetch((call) => {
      if (call.method === 'getSignaturesForAddress') {
        return [
          {
            signature: transactionSignature,
            slot: 42,
            err: null,
            confirmationStatus: 'finalized',
          },
        ];
      }
      if (call.method === 'getTransaction') {
        return {
          slot: 42,
          blockTime: 2_000_000_000,
          meta: {
            err: null,
            logMessages: [
              `Program ${PROGRAM_ID} invoke [1]`,
              'Program data: not-base64',
              `Program ${PROGRAM_ID} success`,
            ],
          },
          transaction: {
            signatures: [transactionSignature],
            message: { instructions: [{ programId: PROGRAM_ID }] },
          },
        };
      }
      throw new Error(`Unexpected RPC method ${call.method}`);
    });
    const repository = new MemoryDeskRepository();
    const worker = new IndexerWorker({
      repository,
      source: source(rpc.fetch),
      programId: PROGRAM_ID,
    });

    await expect(worker.reconcileOnce()).rejects.toThrow('non-canonical base64');
    expect(await repository.getChainCursor(STREAM)).toBeNull();
  });

  it('does not advance when a provider omits finalized log metadata', async () => {
    const transactionSignature = signature(41);
    const rpc = createBoundRpcFetch((call) => {
      if (call.method === 'getSignaturesForAddress') {
        return [
          {
            signature: transactionSignature,
            slot: 42,
            err: null,
            confirmationStatus: 'finalized',
          },
        ];
      }
      if (call.method === 'getTransaction') {
        return {
          slot: 42,
          blockTime: 2_000_000_000,
          meta: { err: null, logMessages: null },
          transaction: {
            signatures: [transactionSignature],
            message: { instructions: [{ programId: PROGRAM_ID }] },
          },
        };
      }
      throw new Error(`Unexpected RPC method ${call.method}`);
    });
    const repository = new MemoryDeskRepository();
    const worker = new IndexerWorker({
      repository,
      source: source(rpc.fetch),
      programId: PROGRAM_ID,
    });

    await expect(worker.reconcileOnce()).rejects.toMatchObject({
      name: 'SolanaRpcRequestError',
      retryable: true,
    });
    expect(await repository.getChainCursor(STREAM)).toBeNull();
  });
});

describe('SolanaRpcClient transport recovery', () => {
  it('retries HTTP 429 and lagging minContextSlot errors with bounded exponential backoff', async () => {
    let attempt = 0;
    const sleeps: number[] = [];
    const rpc = createRpcFetch((call) => {
      attempt += 1;
      if (attempt === 1) return new Response(null, { status: 429 });
      if (attempt === 2) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: call.id,
            error: { code: -32016, message: 'Minimum context slot has not been reached' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return 'ok';
    });
    const client = new SolanaRpcClient({
      rpcUrl: 'https://rpc.example.test',
      fetch: rpc.fetch,
      maxRetries: 2,
      baseBackoffMs: 10,
      maxBackoffMs: 100,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
    });

    await expect(client.request('getHealth', [])).resolves.toBe('ok');
    expect(rpc.calls).toHaveLength(3);
    expect(sleeps).toEqual([10, 20]);
  });

  it('aborts timed-out requests and surfaces a retryable error after the retry budget', async () => {
    let calls = 0;
    const hangingFetch: typeof globalThis.fetch = async (_input, init) => {
      calls += 1;
      const signal = init?.signal;
      if (signal === null || signal === undefined) throw new Error('Missing request signal');
      return new Promise<Response>((_resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    const client = new SolanaRpcClient({
      rpcUrl: 'https://rpc.example.test',
      fetch: hangingFetch,
      timeoutMs: 5,
      maxRetries: 1,
      baseBackoffMs: 1,
      sleep: async () => undefined,
    });

    const request = client.request('getSlot', []);
    await expect(request).rejects.toMatchObject({
      name: 'SolanaRpcRequestError',
      retryable: true,
    } satisfies Partial<SolanaRpcRequestError>);
    expect(calls).toBe(2);
  });
});
