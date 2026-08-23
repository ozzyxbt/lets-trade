import { bytesToBase64, encodeCanonicalOffer } from '@desk/domain';
import { CLASSIC_TOKEN_PROGRAM_ID } from '@desk/solana-client';
import { Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import { validateReviewedTransactionCommand } from '../../src/bridge/reviewed-signing';

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte));
const blockhash = '11111111111111111111111111111111';

function selfDescribedCommand(action: 'delegation' | 'atomic_fill' = 'delegation') {
  const payer = Keypair.generate();
  const targetMint = key(4);
  const program = key(2);
  const instruction = SystemProgram.transfer({
    fromPubkey: payer.publicKey,
    toPubkey: key(30),
    lamports: 1,
  });
  const transaction = new Transaction({
    feePayer: payer.publicKey,
    recentBlockhash: blockhash,
  }).add(instruction);
  const canonicalOffer = encodeCanonicalOffer({
    version: 1,
    chain: 'solana',
    clusterGenesisHash: key(1).toBase58(),
    programId: program.toBase58(),
    maker: key(3).toBase58(),
    taker: payer.publicKey.toBase58(),
    get: [
      {
        type: 'nft',
        mint: targetMint.toBase58(),
        tokenProgram: CLASSIC_TOKEN_PROGRAM_ID.toBase58(),
        amount: '1',
      },
    ],
    give: [{ type: 'spl_token', mint: key(5).toBase58(), amountBaseUnits: '1' }],
    expiryUnix: '2000000000',
    nonce: '7',
    salt: 'ab'.repeat(32),
  });
  return {
    payer,
    command: {
      type: 'SIGN_REVIEWED_TRANSACTION' as const,
      tabId: 7,
      routeKey: 'https://collectorcrypt.com/assets/solana/example',
      targetMint: targetMint.toBase58(),
      walletId: 'legacy:phantom',
      address: payer.publicKey.toBase58(),
      chain: 'solana:localnet' as const,
      transactionBase64: bytesToBase64(
        transaction.serialize({ requireAllSignatures: false, verifySignatures: false }),
      ),
      transactionKind: 'legacy' as const,
      timeoutMs: 60_000,
      review: {
        action,
        payer: payer.publicKey.toBase58(),
        recentBlockhash: blockhash,
        instructions: [
          {
            programId: instruction.programId.toBase58(),
            accounts: instruction.keys.map((account) => ({
              pubkey: account.pubkey.toBase58(),
              isSigner: account.isSigner,
              isWritable: account.isWritable,
            })),
            dataBase64: bytesToBase64(new Uint8Array(instruction.data)),
          },
        ],
        ...(action === 'atomic_fill'
          ? {
              atomicFill: {
                programId: program.toBase58(),
                canonicalOfferBase64: bytesToBase64(canonicalOffer),
                makerSignatureBase64: bytesToBase64(new Uint8Array(64).fill(9)),
              },
            }
          : {}),
      },
    },
  };
}

describe('reviewed wallet transaction gate', () => {
  it('keeps non-fill actions disabled until each has semantic validation', async () => {
    const { command } = selfDescribedCommand();
    await expect(validateReviewedTransactionCommand(command)).rejects.toThrow(
      /only enables semantic validation for atomic fills/,
    );
  });

  it('rejects a self-described transfer presented as an atomic fill', async () => {
    const { command } = selfDescribedCommand('atomic_fill');
    await expect(validateReviewedTransactionCommand(command, 1_900_000_000n)).rejects.toThrow(
      /cannot semantically review compute-budget or ATA preludes/,
    );
  });

  it('rejects bytes signed before the exact atomic review gate', async () => {
    const { command, payer } = selfDescribedCommand('atomic_fill');
    const signed = Transaction.from(
      Uint8Array.from(atob(command.transactionBase64), (character) => character.charCodeAt(0)),
    );
    signed.partialSign(payer);
    await expect(
      validateReviewedTransactionCommand(
        { ...command, transactionBase64: bytesToBase64(signed.serialize()) },
        1_900_000_000n,
      ),
    ).rejects.toThrow(/unsigned reviewed transactions/);
  });

  it('rejects versioned signing until the ALT lifecycle crosses the review boundary', async () => {
    const { command } = selfDescribedCommand('atomic_fill');
    await expect(
      validateReviewedTransactionCommand(
        { ...command, transactionKind: 'versioned' },
        1_900_000_000n,
      ),
    ).rejects.toMatchObject({
      code: 'ADDRESS_LOOKUP_REQUIRED',
      message: expect.stringMatching(/authenticate and pin the complete ALT snapshot/),
    });
  });
});
