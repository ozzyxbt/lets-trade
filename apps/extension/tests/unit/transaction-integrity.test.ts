import {
  Keypair,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import {
  assertWalletPreservedTransaction,
  assertWalletSignatureAuthentic,
} from '../../src/bridge/transaction-integrity';

const blockhash = '11111111111111111111111111111111';

function serializedLegacy(signer: Keypair, destination: Keypair): Uint8Array {
  const transaction = new Transaction({
    feePayer: signer.publicKey,
    recentBlockhash: blockhash,
  }).add(
    SystemProgram.transfer({
      fromPubkey: signer.publicKey,
      toPubkey: destination.publicKey,
      lamports: 1,
    }),
  );
  return transaction.serialize({ requireAllSignatures: false, verifySignatures: false });
}

describe('wallet transaction integrity', () => {
  it('accepts a legacy transaction when only the expected signature changes', () => {
    const signer = Keypair.generate();
    const unsigned = serializedLegacy(signer, Keypair.generate());
    const signed = Transaction.from(unsigned);
    signed.partialSign(signer);

    expect(() =>
      assertWalletPreservedTransaction({
        unsignedTransaction: unsigned,
        signedTransaction: signed.serialize(),
        kind: 'legacy',
        expectedSigner: signer.publicKey.toBase58(),
      }),
    ).not.toThrow();
  });

  it('rejects an altered legacy transfer or a missing signature', () => {
    const signer = Keypair.generate();
    const unsigned = serializedLegacy(signer, Keypair.generate());
    const altered = Transaction.from(serializedLegacy(signer, Keypair.generate()));
    altered.partialSign(signer);

    expect(() =>
      assertWalletPreservedTransaction({
        unsignedTransaction: unsigned,
        signedTransaction: altered.serialize(),
        kind: 'legacy',
        expectedSigner: signer.publicKey.toBase58(),
      }),
    ).toThrow(/changed/);
    expect(() =>
      assertWalletPreservedTransaction({
        unsignedTransaction: unsigned,
        signedTransaction: unsigned,
        kind: 'legacy',
        expectedSigner: signer.publicKey.toBase58(),
      }),
    ).toThrow(/did not add/);
  });

  it('checks the expected signer and compiled message for versioned transactions', () => {
    const signer = Keypair.generate();
    const message = new TransactionMessage({
      payerKey: signer.publicKey,
      recentBlockhash: blockhash,
      instructions: [
        SystemProgram.transfer({
          fromPubkey: signer.publicKey,
          toPubkey: Keypair.generate().publicKey,
          lamports: 1,
        }),
      ],
    }).compileToV0Message();
    const unsignedTransaction = new VersionedTransaction(message);
    const signedTransaction = new VersionedTransaction(message);
    signedTransaction.sign([signer]);

    expect(() =>
      assertWalletPreservedTransaction({
        unsignedTransaction: unsignedTransaction.serialize(),
        signedTransaction: signedTransaction.serialize(),
        kind: 'versioned',
        expectedSigner: signer.publicKey.toBase58(),
      }),
    ).not.toThrow();
    expect(() =>
      assertWalletPreservedTransaction({
        unsignedTransaction: unsignedTransaction.serialize(),
        signedTransaction: signedTransaction.serialize(),
        kind: 'versioned',
        expectedSigner: Keypair.generate().publicKey.toBase58(),
      }),
    ).toThrow(/not a required/);
  });

  it('rejects signatures the wallet added for any non-reviewed signer', () => {
    const expectedSigner = Keypair.generate();
    const otherSigner = Keypair.generate();
    const message = new TransactionMessage({
      payerKey: expectedSigner.publicKey,
      recentBlockhash: blockhash,
      instructions: [
        new TransactionInstruction({
          programId: SystemProgram.programId,
          keys: [
            { pubkey: expectedSigner.publicKey, isSigner: true, isWritable: true },
            { pubkey: otherSigner.publicKey, isSigner: true, isWritable: false },
          ],
          data: Buffer.alloc(0),
        }),
      ],
    }).compileToV0Message();
    const unsigned = new VersionedTransaction(message);
    const overSigned = new VersionedTransaction(message);
    overSigned.sign([expectedSigner, otherSigner]);

    expect(() =>
      assertWalletPreservedTransaction({
        unsignedTransaction: unsigned.serialize(),
        signedTransaction: overSigned.serialize(),
        kind: 'versioned',
        expectedSigner: expectedSigner.publicKey.toBase58(),
      }),
    ).toThrow(/non-reviewed transaction signature/);
  });

  it('cryptographically verifies wallet output again in extension world', async () => {
    const signer = Keypair.generate();
    const unsigned = serializedLegacy(signer, Keypair.generate());
    const signed = Transaction.from(unsigned);
    signed.partialSign(signer);
    const signedBytes = signed.serialize();

    await expect(
      assertWalletSignatureAuthentic({
        signedTransaction: signedBytes,
        kind: 'legacy',
        expectedSigner: signer.publicKey.toBase58(),
      }),
    ).resolves.toBeUndefined();

    const forged = Transaction.from(signedBytes);
    forged.signatures[0]!.signature!.fill(7);
    await expect(
      assertWalletSignatureAuthentic({
        signedTransaction: forged.serialize({ verifySignatures: false }),
        kind: 'legacy',
        expectedSigner: signer.publicKey.toBase58(),
      }),
    ).rejects.toThrow(/invalid transaction signature/);
  });
});
