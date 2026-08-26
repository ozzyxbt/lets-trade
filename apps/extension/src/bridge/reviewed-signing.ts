import { base64ToBytes, decodeCanonicalOffer, SolanaAddressSchema } from '@desk/domain';
import {
  assertAtomicFillInstructionSequence,
  deriveAtomicFillMakerKnownLookupAddresses,
  loadFrozenAddressLookupTableForSigning,
  SOLANA_PACKET_DATA_SIZE,
  SolanaClientError,
  validateSerializedTransactionIntent,
  validateUnsignedV0AtomicFillTransaction,
} from '@desk/solana-client';
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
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

const LookupTableReviewSchema = z
  .object({
    address: SolanaAddressSchema,
    addresses: z.array(SolanaAddressSchema).min(1).max(256),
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
        lookupTable: LookupTableReviewSchema.optional(),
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
 * Candidate gate for a future one-shot MAIN-world signer. This checkpoint has
 * no persistent wallet bridge and does not invoke the wallet after validation.
 */
export async function validateReviewedTransactionCommand(
  raw: unknown,
  nowUnix = BigInt(Math.floor(Date.now() / 1_000)),
  rpc?: Readonly<{
    rpcUrl: string;
    signal?: AbortSignal;
    fetch?: typeof globalThis.fetch;
  }>,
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
  const transactionBytes = base64ToBytes(command.transactionBase64);
  if (transactionBytes.length > SOLANA_PACKET_DATA_SIZE) {
    throw new SolanaClientError(
      'TRANSACTION_TOO_LARGE',
      `Reviewed transaction exceeds the ${SOLANA_PACKET_DATA_SIZE}-byte packet limit.`,
    );
  }
  const atomic = command.review.atomicFill;
  if (!atomic) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Atomic fill review data is missing.');
  }
  const canonicalOffer = base64ToBytes(atomic.canonicalOfferBase64);
  const makerSignature = base64ToBytes(atomic.makerSignatureBase64);
  const offer = decodeCanonicalOffer(canonicalOffer);
  const reviewedInstructions = command.review.instructions.map(
    (instruction) =>
      new TransactionInstruction({
        programId: new PublicKey(instruction.programId),
        keys: instruction.accounts.map((account) => ({
          pubkey: new PublicKey(account.pubkey),
          isSigner: account.isSigner,
          isWritable: account.isWritable,
        })),
        data: base64ToBytes(instruction.dataBase64) as TransactionInstruction['data'],
      }),
  );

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

  const exactIntent = {
    payer: command.review.payer,
    recentBlockhash: command.review.recentBlockhash,
    instructions: command.review.instructions.map((instruction) => ({
      programId: instruction.programId,
      accounts: instruction.accounts,
      data: base64ToBytes(instruction.dataBase64),
    })),
  };
  if (command.transactionKind === 'versioned') {
    if (!command.review.lookupTable || !rpc?.rpcUrl) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_REQUIRED',
        'Versioned review requires a complete lookup snapshot and configured RPC.',
      );
    }
    const makerKnownAddresses = deriveAtomicFillMakerKnownLookupAddresses({
      payer: command.review.payer,
      instructions: reviewedInstructions,
      canonicalOffer,
    }).map((address) => address.toBase58());
    if (
      makerKnownAddresses.length !== command.review.lookupTable.addresses.length ||
      makerKnownAddresses.some(
        (address, index) => address !== command.review.lookupTable!.addresses[index],
      )
    ) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        'Lookup table contents violate the maker-known address policy.',
      );
    }
    const lookupTable = await loadFrozenAddressLookupTableForSigning({
      rpcUrl: rpc.rpcUrl,
      snapshot: {
        address: command.review.lookupTable.address,
        addresses: command.review.lookupTable.addresses,
      },
      ...(rpc.signal === undefined ? {} : { signal: rpc.signal }),
      ...(rpc.fetch === undefined ? {} : { fetch: rpc.fetch }),
    });
    await validateUnsignedV0AtomicFillTransaction(
      transactionBytes,
      {
        payer: command.review.payer,
        recentBlockhash: command.review.recentBlockhash,
        instructions: reviewedInstructions,
        programId: atomic.programId,
        canonicalOffer,
        makerSignature,
      },
      lookupTable,
    );
  } else {
    if (command.review.lookupTable !== undefined) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        'Legacy transactions cannot include a lookup-table review.',
      );
    }
    const decoded = validateSerializedTransactionIntent(transactionBytes, exactIntent);
    if (decoded.version !== 'legacy') {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Serialized transaction version differs from the reviewed version.',
      );
    }
    if (decoded.signatures.some((signature) => signature.some((byte) => byte !== 0))) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'The reviewed signer only accepts unsigned transactions.',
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
