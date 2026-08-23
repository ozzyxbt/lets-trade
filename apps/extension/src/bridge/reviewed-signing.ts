import { base64ToBytes, decodeCanonicalOffer, SolanaAddressSchema } from '@desk/domain';
import {
  assertAtomicFillInstructionSequence,
  SolanaClientError,
  validateSerializedTransactionIntent,
} from '@desk/solana-client';
import { z } from 'zod';

const Base64Schema = z
  .string()
  .min(4)
  .max(16_384)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)
  .refine((value) => {
    try {
      base64ToBytes(value);
      return true;
    } catch {
      return false;
    }
  }, 'Expected canonical RFC 4648 base64');

const ExactAccountIntentSchema = z
  .object({
    pubkey: SolanaAddressSchema,
    isSigner: z.boolean(),
    isWritable: z.boolean(),
  })
  .strict();

const ExactInstructionIntentSchema = z
  .object({
    programId: SolanaAddressSchema,
    accounts: z.array(ExactAccountIntentSchema).max(96),
    dataBase64: Base64Schema,
  })
  .strict();

const AtomicFillReviewSchema = z
  .object({
    programId: SolanaAddressSchema,
    canonicalOfferBase64: Base64Schema,
    makerSignatureBase64: Base64Schema.refine(
      (value) => base64ToBytes(value).length === 64,
      'Expected a 64-byte maker signature',
    ),
  })
  .strict();

export const ReviewedTransactionCommandSchema = z
  .object({
    type: z.literal('SIGN_REVIEWED_TRANSACTION'),
    tabId: z.number().int().nonnegative(),
    routeKey: z.string().min(1).max(2048),
    targetMint: SolanaAddressSchema,
    walletId: z.string().min(1).max(128),
    address: SolanaAddressSchema,
    chain: z.enum(['solana:localnet', 'solana:devnet']),
    transactionBase64: Base64Schema,
    transactionKind: z.enum(['legacy', 'versioned']),
    timeoutMs: z.number().int().min(1_000).max(120_000).default(60_000),
    review: z
      .object({
        action: z.enum(['delegation', 'atomic_fill', 'cancel', 'nonce_advance', 'revoke']),
        payer: SolanaAddressSchema,
        recentBlockhash: SolanaAddressSchema,
        instructions: z.array(ExactInstructionIntentSchema).min(1).max(32),
        atomicFill: AtomicFillReviewSchema.optional(),
      })
      .strict(),
  })
  .strict();

export type ReviewedTransactionCommand = z.infer<typeof ReviewedTransactionCommandSchema>;

export type ValidatedReviewedTransaction = Readonly<{
  walletPayload: {
    walletId: string;
    address: string;
    chain: 'solana:localnet' | 'solana:devnet';
    transactionBase64: string;
    transactionKind: 'legacy' | 'versioned';
  };
  action: ReviewedTransactionCommand['review']['action'];
}>;

/**
 * Mandatory gate before a serialized transaction may cross into page MAIN
 * world. It rejects hidden instructions/accounts/data, pre-signed bytes, and
 * malformed atomic-fill ordering even if a compromised API supplied them.
 */
export async function validateReviewedTransactionCommand(
  raw: unknown,
  nowUnix = BigInt(Math.floor(Date.now() / 1_000)),
): Promise<ValidatedReviewedTransaction> {
  const command = ReviewedTransactionCommandSchema.parse(raw);
  if (command.review.action !== 'atomic_fill') {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'This extension build only enables semantic validation for atomic fills.',
    );
  }
  if (command.review.action === 'atomic_fill' && command.review.atomicFill === undefined) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Atomic fill review data is required.');
  }
  if (command.review.action !== 'atomic_fill' && command.review.atomicFill !== undefined) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Atomic fill review data is not valid for this transaction action.',
    );
  }
  if (command.address !== command.review.payer) {
    throw new SolanaClientError(
      'WRONG_ACCOUNTS',
      'The connected wallet must be the reviewed transaction payer.',
    );
  }
  if (command.transactionKind === 'versioned') {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_REQUIRED',
      'Versioned signing stays disabled until the extension can authenticate and pin the complete ALT snapshot.',
    );
  }
  const transactionBytes = base64ToBytes(command.transactionBase64);
  const decoded = validateSerializedTransactionIntent(transactionBytes, {
    payer: command.review.payer,
    recentBlockhash: command.review.recentBlockhash,
    instructions: command.review.instructions.map((instruction) => ({
      programId: instruction.programId,
      accounts: instruction.accounts,
      data: base64ToBytes(instruction.dataBase64),
    })),
  });
  const expectedVersion = command.transactionKind === 'legacy' ? 'legacy' : 0;
  if (decoded.version !== expectedVersion) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Serialized transaction version differs from the reviewed version.',
    );
  }
  if (decoded.signatures.some((signature) => signature.some((byte) => byte !== 0))) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'The wallet bridge only accepts unsigned reviewed transactions.',
    );
  }

  if (command.review.action === 'atomic_fill') {
    const atomic = command.review.atomicFill;
    if (!atomic) {
      throw new SolanaClientError('INTENT_MISMATCH', 'Atomic fill review data is missing.');
    }
    const canonicalOffer = base64ToBytes(atomic.canonicalOfferBase64);
    const makerSignature = base64ToBytes(atomic.makerSignatureBase64);
    const offer = decodeCanonicalOffer(canonicalOffer);
    if (offer.programId !== atomic.programId) {
      throw new SolanaClientError(
        'DOMAIN_MISMATCH',
        'Atomic fill program differs from the signed offer domain.',
      );
    }
    if (offer.get[0].mint !== command.targetMint) {
      throw new SolanaClientError(
        'OWNER_MISMATCH',
        'Atomic fill target differs from the reviewed active-page mint.',
      );
    }
    if (offer.taker !== null && offer.taker !== command.address) {
      throw new SolanaClientError(
        'OWNER_MISMATCH',
        'This signed offer is restricted to a different taker.',
      );
    }
    if (nowUnix >= BigInt(offer.expiryUnix)) {
      throw new SolanaClientError('OFFER_EXPIRED', 'The offer expired before wallet signing.');
    }
    if (decoded.instructions.length !== 2) {
      throw new SolanaClientError(
        'WRONG_INSTRUCTION_ORDER',
        'This extension build cannot semantically review compute-budget or ATA preludes.',
      );
    }
    await assertAtomicFillInstructionSequence(decoded.instructions, {
      programId: atomic.programId,
      canonicalOffer,
      makerSignature,
    });
  }

  return {
    action: command.review.action,
    walletPayload: {
      walletId: command.walletId,
      address: command.address,
      chain: command.chain,
      transactionBase64: command.transactionBase64,
      transactionKind: command.transactionKind,
    },
  };
}
