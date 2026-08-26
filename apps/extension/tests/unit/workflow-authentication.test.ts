import { bytesToBase64, encodeBase58, encodeCanonicalOffer } from '@desk/domain';
import {
  buildDeterministicLegacyTransaction,
  buildReviewedDeskCancelOffer,
  createTransactionOrchestrationState,
  digestTransactionBytes,
  reduceTransactionOrchestration,
} from '@desk/solana-client';
import { Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import type { ReviewedTransactionCommand } from '../../src/bridge/reviewed-signing';
import { authenticatePersistedReviewedTransaction } from '../../src/transactions/workflow-authentication';

const key = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58();

async function fixture() {
  const maker = Keypair.generate();
  const recentBlockhash = key(8);
  const programId = key(2);
  const canonicalOffer = encodeCanonicalOffer({
    version: 1,
    chain: 'solana',
    clusterGenesisHash: key(1),
    programId,
    maker: maker.publicKey.toBase58(),
    taker: null,
    get: [{ type: 'nft', mint: key(4), tokenProgram: key(5), amount: '1' }],
    give: [{ type: 'nft', mint: key(6), tokenProgram: key(5), amount: '1' }],
    expiryUnix: '2000000000',
    nonce: '0',
    salt: 'ab'.repeat(32),
  });
  const review = await buildReviewedDeskCancelOffer({
    programId,
    expectedClusterGenesisHash: key(1),
    canonicalOffer,
    maker: maker.publicKey,
  });
  const unsigned = buildDeterministicLegacyTransaction({
    payer: maker.publicKey,
    recentBlockhash,
    instructions: review.instructions,
  }).serializedTransaction;
  const transaction = Transaction.from(unsigned);
  transaction.sign(maker);
  const signed = transaction.serialize();
  const command: ReviewedTransactionCommand = {
    type: 'SIGN_REVIEWED_TRANSACTION',
    tabId: 7,
    origin: 'https://collectorcrypt.com',
    routeKey: 'https://collectorcrypt.com/assets/solana/test',
    targetMint: key(4),
    walletId: 'standard:phantom',
    address: maker.publicKey.toBase58(),
    chain: 'solana:localnet',
    transactionBase64: bytesToBase64(unsigned),
    transactionKind: 'legacy',
    timeoutMs: 60_000,
    review: {
      action: 'cancel',
      payer: maker.publicKey.toBase58(),
      recentBlockhash,
      expectedClusterGenesisHash: key(1),
      programId,
      canonicalOfferBase64: bytesToBase64(canonicalOffer),
    },
  };
  const unsignedDigest = await digestTransactionBytes(unsigned);
  let orchestration = createTransactionOrchestrationState({
    operationId: 'cancel:proof',
    operation: 'cancel',
    unsignedTransactionDigest: unsignedDigest,
    recentBlockhash,
    lastValidBlockHeight: '500',
  });
  orchestration = reduceTransactionOrchestration(orchestration, {
    type: 'simulation_succeeded',
    unsignedTransactionDigest: unsignedDigest,
    unitsConsumed: 100,
  });
  orchestration = reduceTransactionOrchestration(orchestration, {
    type: 'wallet_signed',
    unsignedTransactionDigest: unsignedDigest,
    recentBlockhash,
    signedTransactionDigest: await digestTransactionBytes(signed),
    signature: encodeBase58(Transaction.from(signed).signature!),
  });
  return { maker, command, orchestration, signed, recentBlockhash };
}

describe('persisted reviewed transaction proof authentication', () => {
  it('revalidates exact reviewed semantics and the expected Ed25519 signer', async () => {
    const value = await fixture();
    const authenticated = await authenticatePersistedReviewedTransaction(
      {
        reviewedTransaction: value.command,
        orchestration: value.orchestration,
        signedTransactionBase64: bytesToBase64(value.signed),
      },
      { semanticRpcUrl: 'http://127.0.0.1:8899' },
    );
    expect(Array.from(authenticated)).toEqual(Array.from(value.signed));
  });

  it('rejects self-consistent persisted state containing different valid signed bytes', async () => {
    const value = await fixture();
    const maliciousUnsigned = buildDeterministicLegacyTransaction({
      payer: value.maker.publicKey,
      recentBlockhash: value.recentBlockhash,
      instructions: [
        SystemProgram.transfer({
          fromPubkey: value.maker.publicKey,
          toPubkey: new PublicKey(key(99)),
          lamports: 1,
        }),
      ],
    }).serializedTransaction;
    const malicious = Transaction.from(maliciousUnsigned);
    malicious.sign(value.maker);
    const maliciousBytes = malicious.serialize();
    const forgedOrchestration = {
      ...value.orchestration,
      signedTransactionDigest: await digestTransactionBytes(maliciousBytes),
      signature: encodeBase58(malicious.signature!),
    };
    await expect(
      authenticatePersistedReviewedTransaction({
        reviewedTransaction: value.command,
        orchestration: forgedOrchestration,
        signedTransactionBase64: bytesToBase64(maliciousBytes),
      }),
    ).rejects.toThrow(/changed the reviewed transaction message/);
  });

  it('rejects a self-consistent digest/signature field around invalid Ed25519 bytes', async () => {
    const value = await fixture();
    const invalid = Uint8Array.from(value.signed);
    invalid[1] = invalid[1]! ^ 1;
    const forgedOrchestration = {
      ...value.orchestration,
      signedTransactionDigest: await digestTransactionBytes(invalid),
      signature: encodeBase58(Transaction.from(invalid).signature!),
    };
    await expect(
      authenticatePersistedReviewedTransaction({
        reviewedTransaction: value.command,
        orchestration: forgedOrchestration,
        signedTransactionBase64: bytesToBase64(invalid),
      }),
    ).rejects.toThrow(/invalid transaction signature/);
  });
});
