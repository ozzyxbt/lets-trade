import { bytesToBase64 } from '@desk/domain';
import { PublicKey } from '@solana/web3.js';
import { describe, expect, it, vi } from 'vitest';

import { checkClassicNftOwnership } from '../../src/lib/solana-rpc';

const address = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58();
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

function rpcResponse(walletAddress: string, mint: string, amount = 1n): Response {
  const accountData = new Uint8Array(165);
  accountData.set(new PublicKey(mint).toBytes(), 0);
  accountData.set(new PublicKey(walletAddress).toBytes(), 32);
  new DataView(accountData.buffer).setBigUint64(64, amount, true);
  accountData[108] = 1;
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      result: {
        context: { slot: 123 },
        value: [
          {
            account: {
              executable: false,
              owner: TOKEN_PROGRAM,
              data: [bytesToBase64(accountData), 'base64'],
            },
          },
        ],
      },
    }),
    { headers: { 'content-type': 'application/json' } },
  );
}

describe('wallet target ownership check', () => {
  it('requires an initialized classic token account with exact NFT amount', async () => {
    const walletAddress = address(1);
    const mint = address(2);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(rpcResponse(walletAddress, mint));
    await expect(
      checkClassicNftOwnership({
        rpcUrl: 'http://127.0.0.1:8899',
        walletAddress,
        mint,
        fetch: fetchMock,
      }),
    ).resolves.toEqual({ owned: true, checkedSlot: '123', reasonCode: 'OWNER_CONFIRMED' });
    const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      method: string;
      params: unknown[];
    };
    expect(requestBody.method).toBe('getTokenAccountsByOwner');
    expect(requestBody.params).toEqual([
      walletAddress,
      { mint },
      { encoding: 'base64', commitment: 'finalized' },
    ]);
  });

  it('does not treat a zero-balance account as current ownership', async () => {
    const walletAddress = address(1);
    const mint = address(2);
    await expect(
      checkClassicNftOwnership({
        rpcUrl: 'http://127.0.0.1:8899',
        walletAddress,
        mint,
        fetch: vi.fn<typeof fetch>().mockResolvedValue(rpcResponse(walletAddress, mint, 0n)),
      }),
    ).resolves.toMatchObject({ owned: false, reasonCode: 'NOT_CURRENT_OWNER' });
  });

  it('fails closed on malformed RPC data', async () => {
    await expect(
      checkClassicNftOwnership({
        rpcUrl: 'http://127.0.0.1:8899',
        walletAddress: address(1),
        mint: address(2),
        fetch: vi
          .fn<typeof fetch>()
          .mockResolvedValue(new Response(JSON.stringify({ result: {} }))),
      }),
    ).rejects.toThrow(/invalid ownership response/);
  });
});
