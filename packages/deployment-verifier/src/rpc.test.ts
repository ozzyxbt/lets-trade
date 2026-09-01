import { PublicKey } from '@solana/web3.js';
import { describe, expect, it, vi } from 'vitest';

import { HttpFinalizedRpcClient, MAX_RPC_RESPONSE_BYTES } from './rpc.js';

function address(fill: number): string {
  return new PublicKey(new Uint8Array(32).fill(fill)).toBase58();
}

function response(result: unknown, id = 1): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('HttpFinalizedRpcClient', () => {
  it('rejects credentials and non-loopback plaintext endpoints at the transport boundary', () => {
    expect(() => new HttpFinalizedRpcClient('https://u:p@rpc.example.test')).toThrow(/credentials/);
    expect(() => new HttpFinalizedRpcClient('http://rpc.example.test')).toThrow(/HTTPS/);
    expect(() => new HttpFinalizedRpcClient('http://127.0.0.1:8899')).not.toThrow();
  });

  it('forces finalized account reads, minContextSlot, base64, and redirect refusal', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      response({
        context: { slot: 12 },
        value: [
          {
            data: [Buffer.from([1, 2, 3]).toString('base64'), 'base64'],
            executable: false,
            owner: address(2),
          },
        ],
      }),
    );
    const rpc = new HttpFinalizedRpcClient('https://rpc.example.test/key', { fetch: fetchMock });
    await expect(rpc.getMultipleAccounts([address(1)], { minContextSlot: 10n })).resolves.toEqual({
      slot: 12n,
      accounts: [{ data: Uint8Array.of(1, 2, 3), executable: false, owner: address(2) }],
    });
    const init = fetchMock.mock.calls[0]![1]!;
    expect(init.redirect).toBe('error');
    const body = JSON.parse(String(init.body)) as { params: unknown[] };
    expect(body.params[1]).toMatchObject({
      commitment: 'finalized',
      encoding: 'base64',
      minContextSlot: 10,
    });
  });

  it('enumerates by discriminator without a dataSize filter', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      response({
        context: { slot: 20 },
        value: [
          {
            pubkey: address(3),
            account: {
              data: [Buffer.from([9]).toString('base64'), 'base64'],
              executable: false,
              owner: address(1),
            },
          },
        ],
      }),
    );
    const rpc = new HttpFinalizedRpcClient('https://rpc.example.test', { fetch: fetchMock });
    await expect(
      rpc.getProgramAccounts(address(1), { discriminatorBase58: 'abc' }, { minContextSlot: 19n }),
    ).resolves.toMatchObject({ slot: 20n });
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body)) as {
      params: Array<Record<string, unknown>>;
    };
    const config = body.params[1] as { filters: unknown[] };
    expect(config).toMatchObject({
      commitment: 'finalized',
      withContext: true,
      minContextSlot: 19,
    });
    expect(config.filters).toEqual([{ memcmp: { offset: 0, bytes: 'abc' } }]);
  });

  it('gets exact block time and validates JSON-RPC ids and errors', async () => {
    const ok = new HttpFinalizedRpcClient('https://rpc.example.test', {
      fetch: vi.fn<typeof fetch>().mockResolvedValue(response(1_788_048_000)),
    });
    await expect(ok.getBlockTime(42n)).resolves.toBe(1_788_048_000n);
    const wrongId = new HttpFinalizedRpcClient('https://rpc.example.test', {
      fetch: vi.fn<typeof fetch>().mockResolvedValue(response('ok', 9)),
    });
    await expect(wrongId.getGenesisHash()).rejects.toThrow(/id mismatch/);
    const rpcError = new HttpFinalizedRpcClient('https://rpc.example.test', {
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -1, message: 'secret' } }),
          ),
        ),
    });
    await expect(rpcError.getGenesisHash()).rejects.toThrow(/failed \(-1\)/);
  });

  it('rejects malformed base64, wrong counts, HTTP failures, and unsafe slots', async () => {
    const malformed = new HttpFinalizedRpcClient('https://rpc.example.test', {
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        response({
          context: { slot: 1 },
          value: [{ data: ['%', 'base64'], executable: false, owner: address(1) }],
        }),
      ),
    });
    await expect(malformed.getMultipleAccounts([address(1)])).rejects.toThrow(/base64/);
    const wrongCount = new HttpFinalizedRpcClient('https://rpc.example.test', {
      fetch: vi.fn<typeof fetch>().mockResolvedValue(response({ context: { slot: 1 }, value: [] })),
    });
    await expect(wrongCount.getMultipleAccounts([address(1)])).rejects.toThrow(/count/);
    const failed = new HttpFinalizedRpcClient('https://rpc.example.test', {
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 503 })),
    });
    await expect(failed.getGenesisHash()).rejects.toThrow(/HTTP 503/);
    await expect(failed.getBlockTime(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).rejects.toThrow(
      /safe range/,
    );
    const missingBody = new HttpFinalizedRpcClient('https://rpc.example.test', {
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 })),
    });
    await expect(missingBody.getGenesisHash()).rejects.toThrow(/body is missing/);
  });

  it('rejects a chunked oversized body without Content-Length as soon as it crosses the cap', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_RPC_RESPONSE_BYTES));
        controller.enqueue(Uint8Array.of(0));
      },
      cancel() {
        cancelled = true;
      },
    });
    const rpc = new HttpFinalizedRpcClient('https://rpc.example.test', {
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
        ),
    });
    await expect(rpc.getGenesisHash()).rejects.toThrow(/body limit/);
    expect(cancelled).toBe(true);
  });

  it('accepts a missing-length chunked response exactly at the inclusive body cap', async () => {
    const envelope = new TextEncoder().encode(
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: address(1) }),
    );
    const exact = new Uint8Array(MAX_RPC_RESPONSE_BYTES).fill(0x20);
    exact.set(envelope);
    let offset = 0;
    const chunkSize = 1024 * 1024;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset === exact.length) {
          controller.close();
          return;
        }
        const end = Math.min(offset + chunkSize, exact.length);
        controller.enqueue(exact.subarray(offset, end));
        offset = end;
      },
    });
    const rpc = new HttpFinalizedRpcClient('https://rpc.example.test', {
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
        ),
    });
    await expect(rpc.getGenesisHash()).resolves.toBe(address(1));
  });
});
