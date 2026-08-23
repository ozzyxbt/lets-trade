import { SolanaAddressSchema } from '@desk/domain';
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
                  data: z
                    .object({
                      program: z.literal('spl-token'),
                      parsed: z
                        .object({
                          type: z.literal('account'),
                          info: z
                            .object({
                              mint: SolanaAddressSchema,
                              owner: SolanaAddressSchema,
                              state: z.string(),
                              tokenAmount: z
                                .object({
                                  amount: z.string().regex(/^\d+$/),
                                  decimals: z.number().int().nonnegative(),
                                })
                                .passthrough(),
                            })
                            .passthrough(),
                        })
                        .passthrough(),
                    })
                    .passthrough(),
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
 * A UI eligibility check only. The settlement program must repeat ownership,
 * amount, token-program, allowlist, and destination checks during execution.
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
      params: [walletAddress, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }],
    }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  if (!response.ok) throw new Error(`Solana RPC returned HTTP ${response.status}`);
  const parsed = TokenAccountsResponseSchema.safeParse(await response.json());
  if (!parsed.success) throw new Error('Solana RPC returned an invalid ownership response');

  const owned = parsed.data.result.value.some(({ account }) => {
    const info = account.data.parsed.info;
    return (
      account.owner === TOKEN_PROGRAM_ID &&
      info.owner === walletAddress &&
      info.mint === mint &&
      info.state === 'initialized' &&
      info.tokenAmount.amount === '1' &&
      info.tokenAmount.decimals === 0
    );
  });
  return {
    owned,
    checkedSlot: parsed.data.result.context.slot.toString(),
    reasonCode: owned ? 'OWNER_CONFIRMED' : 'NOT_CURRENT_OWNER',
  };
}
