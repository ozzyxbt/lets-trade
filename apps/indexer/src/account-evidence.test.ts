import { createHash } from 'node:crypto';

import { bytesToBase64, decodeBase58Bytes, encodeBase58, hexToBytes } from '@desk/domain';
import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import { attachFinalizedAccountEvidence } from './account-evidence.js';
import {
  normalizeProgramEvent,
  ProgramEventDecodeError,
  type RawProgramEvent,
} from './decoders.js';

const PROGRAM_ID = encodeBase58(new Uint8Array(32).fill(21));
const OTHER_PROGRAM_ID = encodeBase58(new Uint8Array(32).fill(22));
const MAKER = encodeBase58(new Uint8Array(32).fill(23));
const TAKER = encodeBase58(new Uint8Array(32).fill(24));
const GET_MINT = encodeBase58(new Uint8Array(32).fill(25));
const GIVE_MINT = encodeBase58(new Uint8Array(32).fill(26));
const USDC_MINT = encodeBase58(new Uint8Array(32).fill(27));
const TX_SIGNATURE = encodeBase58(new Uint8Array(64).fill(28));
const OFFER_HASH = 'ab'.repeat(32);

function concatBytes(...values: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(values.reduce((length, value) => length + value.length, 0));
  let offset = 0;
  for (const value of values) {
    result.set(value, offset);
    offset += value.length;
  }
  return result;
}

function unsignedLittleEndian(value: bigint, length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let remaining = value;
  for (let index = 0; index < length; index += 1) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytes;
}

function accountDiscriminator(name: string): Uint8Array {
  return createHash('sha256').update(`account:${name}`).digest().subarray(0, 8);
}

function rawAccount(name: string, fields: readonly Uint8Array[], owner = PROGRAM_ID) {
  return {
    owner,
    executable: false,
    dataBase64: bytesToBase64(concatBytes(accountDiscriminator(name), ...fields)),
  } as const;
}

function eventBase() {
  return {
    programId: PROGRAM_ID,
    txSignature: TX_SIGNATURE,
    instructionIndex: 1,
    eventIndex: 0,
    slot: '42',
    commitment: 'finalized' as const,
    observedAt: '2026-08-24T00:00:00.000Z',
  };
}

function makerNonceEvent(): RawProgramEvent {
  return {
    ...eventBase(),
    event: {
      name: 'MakerMinNonceAdvanced',
      maker: MAKER,
      previousMinNonce: '4',
      newMinNonce: '7',
      evidence: null,
    },
  };
}

function settledEvent(): RawProgramEvent {
  return {
    ...eventBase(),
    event: {
      name: 'OfferSettledV1',
      offerHash: OFFER_HASH,
      maker: MAKER,
      taker: TAKER,
      getMint: GET_MINT,
      giveMints: [GIVE_MINT],
      usdcMint: USDC_MINT,
      usdcAmount: '9000000',
      feeBps: 0,
      filledAt: '2000000000',
      evidence: null,
    },
  };
}

describe('finalized account evidence', () => {
  it('accepts a current MakerState at or beyond an older nonce event', async () => {
    const program = new PublicKey(PROGRAM_ID);
    const [address, bump] = PublicKey.findProgramAddressSync(
      [Buffer.from('maker'), Buffer.from(decodeBase58Bytes(MAKER, 32))],
      program,
    );
    const account = rawAccount('MakerState', [
      decodeBase58Bytes(MAKER, 32),
      unsignedLittleEndian(9n, 8),
      Uint8Array.of(bump),
    ]);

    const [withEvidence] = await attachFinalizedAccountEvidence(
      [makerNonceEvent()],
      PROGRAM_ID,
      async (addresses, minContextSlot) => {
        expect(addresses).toEqual([address.toBase58()]);
        expect(minContextSlot).toBe('42');
        return { slot: '45', accounts: new Map([[address.toBase58(), account]]) };
      },
    );

    expect(withEvidence?.event).toMatchObject({
      name: 'MakerMinNonceAdvanced',
      evidence: { accountType: 'maker_state', maker: MAKER, minNonce: '9', verified: true },
    });
    expect(normalizeProgramEvent(withEvidence, PROGRAM_ID)).toMatchObject({
      kind: 'maker_min_nonce_advanced_v1',
      minNonce: '7',
      makerStateVerified: true,
    });
  });

  it('verifies immutable FillReceipt fields before settlement can be projected', async () => {
    const program = new PublicKey(PROGRAM_ID);
    const [address, bump] = PublicKey.findProgramAddressSync(
      [Buffer.from('fill'), Buffer.from(hexToBytes(OFFER_HASH))],
      program,
    );
    const account = rawAccount('FillReceipt', [
      hexToBytes(OFFER_HASH),
      decodeBase58Bytes(MAKER, 32),
      decodeBase58Bytes(TAKER, 32),
      decodeBase58Bytes(GET_MINT, 32),
      unsignedLittleEndian(1n, 2),
      decodeBase58Bytes(USDC_MINT, 32),
      unsignedLittleEndian(9_000_000n, 8),
      unsignedLittleEndian(2_000_000_000n, 8),
      Uint8Array.of(bump),
    ]);

    const [withEvidence] = await attachFinalizedAccountEvidence(
      [settledEvent()],
      PROGRAM_ID,
      async () => ({ slot: '42', accounts: new Map([[address.toBase58(), account]]) }),
    );
    expect(normalizeProgramEvent(withEvidence, PROGRAM_ID)).toMatchObject({
      kind: 'offer_settled_v1',
      fillReceiptVerified: true,
      offerHash: OFFER_HASH,
    });
  });

  it('rejects stale context, wrong owners, missing PDAs, and mismatched receipt data', async () => {
    const program = new PublicKey(PROGRAM_ID);
    const [makerAddress, makerBump] = PublicKey.findProgramAddressSync(
      [Buffer.from('maker'), Buffer.from(decodeBase58Bytes(MAKER, 32))],
      program,
    );
    const makerAccount = rawAccount('MakerState', [
      decodeBase58Bytes(MAKER, 32),
      unsignedLittleEndian(9n, 8),
      Uint8Array.of(makerBump),
    ]);
    await expect(
      attachFinalizedAccountEvidence([makerNonceEvent()], PROGRAM_ID, async () => ({
        slot: '41',
        accounts: new Map([[makerAddress.toBase58(), makerAccount]]),
      })),
    ).rejects.toThrow('older than the event page');
    await expect(
      attachFinalizedAccountEvidence([makerNonceEvent()], PROGRAM_ID, async () => ({
        slot: '42',
        accounts: new Map([
          [makerAddress.toBase58(), { ...makerAccount, owner: OTHER_PROGRAM_ID }],
        ]),
      })),
    ).rejects.toThrow(ProgramEventDecodeError);
    await expect(
      attachFinalizedAccountEvidence([makerNonceEvent()], PROGRAM_ID, async () => ({
        slot: '42',
        accounts: new Map([[makerAddress.toBase58(), null]]),
      })),
    ).rejects.toThrow('evidence account is missing');

    const [fillAddress, fillBump] = PublicKey.findProgramAddressSync(
      [Buffer.from('fill'), Buffer.from(hexToBytes(OFFER_HASH))],
      program,
    );
    const mismatchedFill = rawAccount('FillReceipt', [
      hexToBytes(OFFER_HASH),
      decodeBase58Bytes(MAKER, 32),
      decodeBase58Bytes(TAKER, 32),
      decodeBase58Bytes(GET_MINT, 32),
      unsignedLittleEndian(2n, 2),
      decodeBase58Bytes(USDC_MINT, 32),
      unsignedLittleEndian(9_000_000n, 8),
      unsignedLittleEndian(2_000_000_000n, 8),
      Uint8Array.of(fillBump),
    ]);
    await expect(
      attachFinalizedAccountEvidence([settledEvent()], PROGRAM_ID, async () => ({
        slot: '42',
        accounts: new Map([[fillAddress.toBase58(), mismatchedFill]]),
      })),
    ).rejects.toThrow('FillReceipt does not match its event');
  });
});
