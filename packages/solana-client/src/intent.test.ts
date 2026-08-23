import { Transaction, TransactionInstruction } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import { CLASSIC_TOKEN_PROGRAM_ID } from './constants.js';
import {
  decodeSerializedTransactionIntent,
  validateUnsignedReviewedTransaction,
} from './intent.js';
import { createClassicApproveCheckedInstruction } from './token.js';
import { key, MAKER } from './test-fixtures.js';

const BLOCKHASH = key(30).toBase58();

function unsignedBytes(instruction: TransactionInstruction): Uint8Array {
  return new Transaction({ feePayer: MAKER, recentBlockhash: BLOCKHASH })
    .add(instruction)
    .serialize({ requireAllSignatures: false, verifySignatures: false });
}

function approval(amount: bigint | string, source = key(20)): TransactionInstruction {
  return createClassicApproveCheckedInstruction({
    source,
    mint: key(21),
    owner: MAKER,
    delegate: key(22),
    amount,
    decimals: 6,
  });
}

describe('pre-bridge transaction intent validation', () => {
  it('decodes and accepts an unsigned transaction exactly matching review', () => {
    const reviewed = approval('9007199254740993');
    const serialized = unsignedBytes(reviewed);
    const decoded = validateUnsignedReviewedTransaction(serialized, {
      payer: MAKER,
      recentBlockhash: BLOCKHASH,
      instructions: [reviewed],
    });
    expect(decoded.version).toBe('legacy');
    expect(decoded.instructions).toHaveLength(1);
    expect(decodeSerializedTransactionIntent(serialized).payer.equals(MAKER)).toBe(true);
  });

  it('rejects a changed economic amount', () => {
    const reviewed = approval('9007199254740993');
    const tampered = approval('9007199254740994');
    expect(() =>
      validateUnsignedReviewedTransaction(unsignedBytes(tampered), {
        payer: MAKER,
        recentBlockhash: BLOCKHASH,
        instructions: [reviewed],
      }),
    ).toThrowError(expect.objectContaining({ code: 'WRONG_AMOUNTS' }));
  });

  it('rejects changed accounts and programs', () => {
    const reviewed = approval(1n);
    expect(() =>
      validateUnsignedReviewedTransaction(unsignedBytes(approval(1n, key(23))), {
        payer: MAKER,
        instructions: [reviewed],
      }),
    ).toThrowError(expect.objectContaining({ code: 'WRONG_ACCOUNTS' }));

    const wrongProgram = new TransactionInstruction({
      programId: key(31),
      keys: reviewed.keys,
      data: reviewed.data,
    });
    expect(() =>
      validateUnsignedReviewedTransaction(unsignedBytes(wrongProgram), {
        payer: MAKER,
        instructions: [reviewed],
      }),
    ).toThrowError(expect.objectContaining({ code: 'WRONG_PROGRAM' }));
    expect(reviewed.programId.equals(CLASSIC_TOKEN_PROGRAM_ID)).toBe(true);
  });

  it('rejects malformed transaction bytes', () => {
    expect(() => decodeSerializedTransactionIntent(Uint8Array.of(1, 2, 3))).toThrowError(
      expect.objectContaining({ code: 'MALFORMED_TRANSACTION' }),
    );

    const valid = unsignedBytes(approval(1n));
    const trailing = new Uint8Array(valid.length + 1);
    trailing.set(valid);
    expect(() => decodeSerializedTransactionIntent(trailing)).toThrowError(
      expect.objectContaining({ code: 'MALFORMED_TRANSACTION' }),
    );
  });

  it('rejects a pre-signed transaction at the unsigned bridge gate', () => {
    const reviewed = approval(1n);
    const serialized = unsignedBytes(reviewed);
    serialized[1] = 1;
    expect(() =>
      validateUnsignedReviewedTransaction(serialized, {
        payer: MAKER,
        instructions: [reviewed],
      }),
    ).toThrowError(expect.objectContaining({ code: 'INTENT_MISMATCH' }));
  });
});
