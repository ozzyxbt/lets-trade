import { base64ToBytes, encodeBase58, SolanaAddressSchema } from '@desk/domain';
import { z } from 'zod';

const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

const TokenAccountsResponseSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    result: z
      .object({
        context: z.object({ slot: z.number().int().nonnegative() }).passthrough(),
        value: z.array(
          z
            .object({
              account: z
                .object({
                  executable: z.literal(false),
                  owner: z.string(),
                  data: z.tuple([z.string().min(1), z.literal('base64')]),
                })
                .passthrough(),
            })
            .passthrough(),
        ),
      })
      .passthrough(),
  })
  .passthrough();

export type WalletMintOwnership = Readonly<{
  owned: boolean;
  checkedSlot: string;
  reasonCode: 'OWNER_CONFIRMED' | 'NOT_CURRENT_OWNER';
}>;

/**
 * Finalized classic-NFT ownership observation used by the atomic-fill
 * authorization gate. The settlement program still repeats ownership, amount,
 * token-program, allowlist, and destination checks during execution.
 */
export async function checkClassicNftOwnership(input: {
  rpcUrl: string;
  walletAddress: string;
  mint: string;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
}): Promise<WalletMintOwnership> {
  const walletAddress = SolanaAddressSchema.parse(input.walletAddress);
  const mint = SolanaAddressSchema.parse(input.mint);
  const rpcUrl = new URL(input.rpcUrl);
  if (rpcUrl.protocol !== 'http:' && rpcUrl.protocol !== 'https:') {
    throw new Error('Solana RPC must use HTTP(S)');
  }
  const request = input.fetch ?? globalThis.fetch;
  const response = await request(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: crypto.randomUUID(),
      method: 'getTokenAccountsByOwner',
      params: [walletAddress, { mint }, { encoding: 'base64', commitment: 'finalized' }],
    }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  if (!response.ok) throw new Error(`Solana RPC returned HTTP ${response.status}`);
  const parsed = TokenAccountsResponseSchema.safeParse(await response.json());
  if (!parsed.success) throw new Error('Solana RPC returned an invalid ownership response');

  let owned = false;
  try {
    owned = parsed.data.result.value.some(({ account }) => {
      if (account.owner !== TOKEN_PROGRAM_ID) return false;
      const bytes = base64ToBytes(account.data[0]);
      // Classic SPL Token accounts have a fixed 165-byte layout. Reading the
      // raw account prevents an RPC's jsonParsed representation from becoming
      // an authorization boundary.
      if (bytes.length !== 165 || bytes[108] !== 1) return false;
      const amount = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(
        64,
        true,
      );
      return (
        encodeBase58(bytes.subarray(0, 32)) === mint &&
        encodeBase58(bytes.subarray(32, 64)) === walletAddress &&
        amount === 1n
      );
    });
  } catch {
    throw new Error('Solana RPC returned an invalid ownership response');
  }
  return {
    owned,
    checkedSlot: parsed.data.result.context.slot.toString(),
    reasonCode: owned ? 'OWNER_CONFIRMED' : 'NOT_CURRENT_OWNER',
  };
}
