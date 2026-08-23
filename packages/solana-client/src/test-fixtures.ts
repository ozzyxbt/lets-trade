import { encodeCanonicalOffer, hexToBytes } from '@desk/domain';
import { PublicKey } from '@solana/web3.js';

import { CLASSIC_TOKEN_PROGRAM_ID } from './constants.js';

export function key(byte: number): PublicKey {
  return new PublicKey(new Uint8Array(32).fill(byte));
}

export const CLUSTER = key(1);
export const PROGRAM = key(2);
export const MAKER = key(3);
export const GET_MINT = key(4);
export const GIVE_MINT_A = key(6);
export const TAKER = key(7);
export const GIVE_MINT_B = key(8);
export const USDC_MINT = key(10);

export const OFFER_HASH = hexToBytes(
  '4d9163429217d0eb220d55c05e9f0fb38132c16500ad2e13c993da6247cc551b',
);

export const SIGNATURE = new Uint8Array(64).fill(9);

export function canonicalOfferBytes(): Uint8Array {
  return encodeCanonicalOffer({
    version: 1,
    chain: 'solana',
    clusterGenesisHash: CLUSTER.toBase58(),
    programId: PROGRAM.toBase58(),
    maker: MAKER.toBase58(),
    taker: TAKER.toBase58(),
    get: [
      {
        type: 'nft',
        mint: GET_MINT.toBase58(),
        tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
        amount: '1',
      },
    ],
    give: [
      {
        type: 'nft',
        mint: GIVE_MINT_B.toBase58(),
        tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
        amount: '1',
      },
      {
        type: 'spl_token',
        mint: USDC_MINT.toBase58(),
        amountBaseUnits: '9007199254740993',
      },
      {
        type: 'nft',
        mint: GIVE_MINT_A.toBase58(),
        tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
        amount: '1',
      },
    ],
    expiryUnix: '2147483647',
    nonce: '18446744073709551615',
    salt: 'abababababababababababababababababababababababababababababababab',
  });
}
