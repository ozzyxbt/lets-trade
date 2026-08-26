import { bytesToBase64, encodeBase58, sha256 } from '@desk/domain';
import { BPF_LOADER_UPGRADEABLE_PROGRAM_ID, deriveProtocolConfigPda } from '@desk/solana-client';
import { describe, expect, it, vi } from 'vitest';

import {
  assertBlockhashNotExpired,
  getFinalizedBlockHeight,
  getFinalizedChainDomainObservation,
  getFinalizedLatestBlockhash,
  getFinalizedSignatureObservation,
  sendExactSignedTransaction,
  simulateExactUnsignedTransaction,
} from '../../src/lib/transaction-rpc';

const address = (byte: number) => encodeBase58(new Uint8Array(32).fill(byte));
const signature = encodeBase58(new Uint8Array(64).fill(7));

function rpcResult(result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', result }));
}

describe('exact transaction RPC boundary', () => {
  it('uses finalized blockhash and block-height observations and rejects expiry', async () => {
    const bodies: unknown[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      bodies.push(body);
      return body.method === 'getLatestBlockhash'
        ? rpcResult({
            context: { slot: 41 },
            value: { blockhash: address(1), lastValidBlockHeight: 55 },
          })
        : rpcResult(54);
    });
    await expect(
      getFinalizedLatestBlockhash({ rpcUrl: 'http://127.0.0.1:8899', fetch: fetchMock }),
    ).resolves.toEqual({
      blockhash: address(1),
      lastValidBlockHeight: '55',
      observedSlot: 41,
    });
    await expect(
      getFinalizedBlockHeight({ rpcUrl: 'http://127.0.0.1:8899', fetch: fetchMock }),
    ).resolves.toBe('54');
    expect(bodies).toMatchObject([
      { method: 'getLatestBlockhash', params: [{ commitment: 'finalized' }] },
      { method: 'getBlockHeight', params: [{ commitment: 'finalized' }] },
    ]);
    expect(() =>
      assertBlockhashNotExpired({ currentBlockHeight: '56', lastValidBlockHeight: '55' }),
    ).toThrow(/expired/);
  });

  it('simulates only the exact bytes at finalized commitment without blockhash replacement', async () => {
    const transaction = new Uint8Array([1, 2, 3]);
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        method: string;
        params: [string, Record<string, unknown>];
      };
      expect(body).toEqual(
        expect.objectContaining({
          method: 'simulateTransaction',
          params: [
            bytesToBase64(transaction),
            {
              encoding: 'base64',
              commitment: 'finalized',
              sigVerify: false,
              replaceRecentBlockhash: false,
              minContextSlot: 44,
            },
          ],
        }),
      );
      return rpcResult({ context: { slot: 45 }, value: { err: null, unitsConsumed: 123 } });
    });
    await expect(
      simulateExactUnsignedTransaction({
        rpcUrl: 'http://127.0.0.1:8899',
        fetch: fetchMock,
        transaction,
        minContextSlot: 44,
      }),
    ).resolves.toEqual({ observedSlot: 45, unitsConsumed: 123 });
  });

  it('rejects failed simulation and sends only exact signed bytes with no RPC retries', async () => {
    const transaction = new Uint8Array([9, 8, 7]);
    const simulationFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        rpcResult({ context: { slot: 45 }, value: { err: { InstructionError: [0, 1] } } }),
      );
    await expect(
      simulateExactUnsignedTransaction({
        rpcUrl: 'http://127.0.0.1:8899',
        fetch: simulationFetch,
        transaction,
      }),
    ).rejects.toMatchObject({ code: 'SIMULATION_FAILED' });

    const sendFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
      expect(body).toMatchObject({
        method: 'sendTransaction',
        params: [
          bytesToBase64(transaction),
          {
            encoding: 'base64',
            skipPreflight: true,
            preflightCommitment: 'finalized',
            maxRetries: 0,
            minContextSlot: 44,
          },
        ],
      });
      return rpcResult(signature);
    });
    await expect(
      sendExactSignedTransaction({
        rpcUrl: 'http://127.0.0.1:8899',
        fetch: sendFetch,
        transaction,
        minContextSlot: 44,
      }),
    ).resolves.toBe(signature);
  });

  it('requires a finalized status while observing the current finalized block height', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === 'getBlockHeight') return rpcResult(90);
      return rpcResult({
        context: { slot: 88 },
        value: [{ slot: 87, err: null, confirmationStatus: 'finalized' }],
      });
    });
    await expect(
      getFinalizedSignatureObservation({
        rpcUrl: 'http://127.0.0.1:8899',
        fetch: fetchMock,
        signature,
        recentBlockhash: address(1),
        lastValidBlockHeight: '100',
      }),
    ).resolves.toEqual({
      observedBlockHeight: '90',
      observedSlot: 88,
      status: 'finalized',
    });
  });

  it('does not terminalize provisional errors and accepts a later finalized success', async () => {
    const statuses = [
      {
        context: { slot: 88 },
        value: [{ slot: 87, err: { custom: 1 }, confirmationStatus: 'processed' }],
      },
      { context: { slot: 89 }, value: [null] },
      { context: { slot: 90 }, value: [{ slot: 90, err: null, confirmationStatus: 'finalized' }] },
    ];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === 'getBlockHeight') return rpcResult(90);
      return rpcResult(statuses.shift());
    });
    const input = {
      rpcUrl: 'http://127.0.0.1:8899',
      fetch: fetchMock,
      signature,
      recentBlockhash: address(1),
      lastValidBlockHeight: '100',
    } as const;
    await expect(getFinalizedSignatureObservation(input)).resolves.toMatchObject({
      status: 'processed',
    });
    await expect(getFinalizedSignatureObservation(input)).resolves.toMatchObject({
      status: 'not_found',
    });
    await expect(getFinalizedSignatureObservation(input)).resolves.toMatchObject({
      status: 'finalized',
    });
  });

  it('requires a finalized error before returning a terminal failure', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === 'getBlockHeight') return rpcResult(90);
      return rpcResult({
        context: { slot: 88 },
        value: [{ slot: 87, err: { custom: 1 }, confirmationStatus: 'finalized' }],
      });
    });
    await expect(
      getFinalizedSignatureObservation({
        rpcUrl: 'http://127.0.0.1:8899',
        fetch: fetchMock,
        signature,
        recentBlockhash: address(1),
        lastValidBlockHeight: '100',
      }),
    ).resolves.toMatchObject({ status: 'failed', code: 'UNKNOWN_PROGRAM_ERROR' });
  });

  it('proves expired absence after finalized blockhash invalidity and a staged status re-read', async () => {
    const methods: string[] = [];
    const statusResults = [
      { context: { slot: 100 }, value: [null] },
      {
        context: { slot: 105 },
        value: [{ slot: 104, err: null, confirmationStatus: 'finalized' }],
      },
    ];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      methods.push(body.method);
      if (body.method === 'getBlockHeight') return rpcResult(111);
      if (body.method === 'isBlockhashValid') {
        return rpcResult({ context: { slot: 104 }, value: false });
      }
      return rpcResult(statusResults.shift());
    });
    await expect(
      getFinalizedSignatureObservation({
        rpcUrl: 'http://127.0.0.1:8899',
        fetch: fetchMock,
        signature,
        recentBlockhash: address(1),
        lastValidBlockHeight: '110',
      }),
    ).resolves.toMatchObject({ status: 'finalized', observedSlot: 105 });
    expect(methods).toEqual([
      'getSignatureStatuses',
      'getBlockHeight',
      'isBlockhashValid',
      'getSignatureStatuses',
    ]);
  });

  it('keeps polling unless expired absence is observed at or after blockhash invalidity', async () => {
    const statusResults = [
      { context: { slot: 100 }, value: [null] },
      { context: { slot: 103 }, value: [null] },
    ];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === 'getBlockHeight') return rpcResult(111);
      if (body.method === 'isBlockhashValid') {
        return rpcResult({ context: { slot: 104 }, value: false });
      }
      return rpcResult(statusResults.shift());
    });
    await expect(
      getFinalizedSignatureObservation({
        rpcUrl: 'http://127.0.0.1:8899',
        fetch: fetchMock,
        signature,
        recentBlockhash: address(1),
        lastValidBlockHeight: '110',
      }),
    ).resolves.toMatchObject({ status: 'processed' });
  });

  it('returns not_found after coherent finalized expiry and absence proof', async () => {
    const statusResults = [
      { context: { slot: 100 }, value: [null] },
      { context: { slot: 105 }, value: [null] },
    ];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === 'getBlockHeight') return rpcResult(111);
      if (body.method === 'isBlockhashValid') {
        return rpcResult({ context: { slot: 104 }, value: false });
      }
      return rpcResult(statusResults.shift());
    });
    await expect(
      getFinalizedSignatureObservation({
        rpcUrl: 'http://127.0.0.1:8899',
        fetch: fetchMock,
        signature,
        recentBlockhash: address(1),
        lastValidBlockHeight: '110',
      }),
    ).resolves.toMatchObject({ status: 'not_found', observedSlot: 105 });
  });

  it('binds genesis, executable program, ProtocolConfig owner/discriminator, and safe cap', async () => {
    const genesisHash = address(1);
    const programId = address(2);
    const config = new Uint8Array(175);
    config.set(
      (await sha256(new TextEncoder().encode('account:ProtocolConfig'))).subarray(0, 8),
      0,
    );
    config.set(new Uint8Array(32).fill(9), 8);
    config[40] = 0;
    new DataView(config.buffer).setUint16(41, 0, true);
    config.set(new Uint8Array(32).fill(3), 43);
    config.set(new Uint8Array(32).fill(1), 75);
    config.set(new Uint8Array(32).fill(4), 107);
    config[171] = 1;
    new DataView(config.buffer).setUint16(172, 2, true);
    config[174] = deriveProtocolConfigPda(programId).bump;
    let programOwner = BPF_LOADER_UPGRADEABLE_PROGRAM_ID.toBase58();
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === 'getGenesisHash') return rpcResult(genesisHash);
      return rpcResult({
        context: { slot: 77 },
        value: [
          {
            executable: true,
            owner: programOwner,
            data: ['', 'base64'],
          },
          {
            executable: false,
            owner: programId,
            data: [bytesToBase64(config), 'base64'],
          },
        ],
      });
    });
    await expect(
      getFinalizedChainDomainObservation({
        rpcUrl: 'http://127.0.0.1:8899',
        fetch: fetchMock,
        programId,
      }),
    ).resolves.toMatchObject({
      genesisHash,
      programId,
      protocolConfigGenesisHash: genesisHash,
      protocolConfigPaused: false,
      protocolConfigFeeBps: 0,
      protocolConfigUsdcMint: address(3),
      protocolConfigAllowedTokenPrograms: [address(4)],
      protocolConfigMaxGiveNfts: 2,
      observedSlot: 77,
    });
    programOwner = address(9);
    await expect(
      getFinalizedChainDomainObservation({
        rpcUrl: 'http://127.0.0.1:8899',
        fetch: fetchMock,
        programId,
      }),
    ).rejects.toMatchObject({ code: 'DOMAIN_MISMATCH' });
  });
});
