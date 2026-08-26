import { base64ToBytes, decodeCanonicalOffer, SolanaAddressSchema } from '@desk/domain';
import {
  buildReviewedDeskCancelOffer,
  buildReviewedDeskCreateOffer,
  deriveAtomicFillMakerKnownLookupAddresses,
  deriveOfferCreationAtomicFillLookupAddresses,
  deserializeFrozenAddressLookupTableLifecyclePlan,
  loadFrozenAddressLookupTableForSigning,
  SOLANA_PACKET_DATA_SIZE,
  SolanaClientError,
  validateSignedLegacyTransaction,
  validateSignedReviewedDeskWorkflowTransaction,
  validateSignedV0AtomicFillTransaction,
  validateUnsignedLegacyTransaction,
  validateUnsignedReviewedDeskWorkflowTransaction,
  validateUnsignedV0AtomicFillTransaction,
  type ReviewedAddressLookupTable,
} from '@desk/solana-client';
import { PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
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

const CanonicalU64Schema = z
  .string()
  .regex(/^(?:0|[1-9][0-9]*)$/)
  .max(20);
export const P0_SAFE_MAX_GIVE_NFTS = 2 as const;
export const P0_MAX_COMPUTE_UNIT_LIMIT = 1_400_000 as const;
const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';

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

const LookupTableReviewSchema = z
  .object({
    address: SolanaAddressSchema,
    addresses: z.array(SolanaAddressSchema).min(1).max(256),
  })
  .strict();

const CommonReviewShape = {
  payer: SolanaAddressSchema,
  recentBlockhash: SolanaAddressSchema,
  expectedClusterGenesisHash: SolanaAddressSchema,
} as const;

const AtomicFillReviewSchema = z
  .object({
    ...CommonReviewShape,
    action: z.literal('atomic_fill'),
    programId: SolanaAddressSchema,
    canonicalOfferBase64: Base64Schema,
    makerSignatureBase64: Base64Schema.refine(
      (value) => base64ToBytes(value).length === 64,
      'Expected a 64-byte maker signature',
    ),
    instructions: z.array(ExactInstructionIntentSchema).min(1).max(32),
    lookupTable: LookupTableReviewSchema,
  })
  .strict();

const CreateNftSourceSchema = z
  .object({
    source: SolanaAddressSchema,
    mint: SolanaAddressSchema,
    tokenProgram: SolanaAddressSchema.optional(),
  })
  .strict();

const CreateUsdcSourceSchema = z
  .object({
    source: SolanaAddressSchema,
    mint: SolanaAddressSchema,
    amountBaseUnits: CanonicalU64Schema,
    decimals: z.number().int().min(0).max(255),
    tokenProgram: SolanaAddressSchema.optional(),
  })
  .strict();

const CreatePrepReviewSchema = z
  .object({
    ...CommonReviewShape,
    action: z.literal('create_prep'),
    programId: SolanaAddressSchema,
    canonicalOfferBase64: Base64Schema,
    makerStateExists: z.boolean(),
    giveNfts: z.array(CreateNftSourceSchema).min(1).max(P0_SAFE_MAX_GIVE_NFTS),
    usdc: CreateUsdcSourceSchema.optional(),
  })
  .strict();

const CancelReviewSchema = z
  .object({
    ...CommonReviewShape,
    action: z.literal('cancel'),
    programId: SolanaAddressSchema,
    canonicalOfferBase64: Base64Schema,
    revokeSources: z.array(SolanaAddressSchema).max(9).optional(),
  })
  .strict();

const AllowlistSelectionSchema = z
  .object({
    kind: z.union([z.literal(0), z.literal(1)]),
    key: SolanaAddressSchema,
  })
  .strict();

const AltNftSourceSchema = z
  .object({
    source: SolanaAddressSchema,
    mint: SolanaAddressSchema,
    allowlist: AllowlistSelectionSchema,
  })
  .strict();

const AltUsdcSourceSchema = z
  .object({ source: SolanaAddressSchema, mint: SolanaAddressSchema })
  .strict();

const SerializedAltPlanSchema = z
  .object({
    version: z.literal(1),
    tableAddress: SolanaAddressSchema,
    authority: SolanaAddressSchema,
    payer: SolanaAddressSchema,
    recentSlot: CanonicalU64Schema,
    addresses: z.array(SolanaAddressSchema).min(1).max(256),
  })
  .strict();

const AltLifecycleReviewSchema = z
  .object({
    ...CommonReviewShape,
    action: z.literal('alt_lifecycle'),
    programId: SolanaAddressSchema,
    canonicalOfferBase64: Base64Schema,
    targetNftAllowlist: AllowlistSelectionSchema,
    giveNfts: z.array(AltNftSourceSchema).min(1).max(P0_SAFE_MAX_GIVE_NFTS),
    usdc: AltUsdcSourceSchema.optional(),
    plan: SerializedAltPlanSchema,
    stepIndex: z.number().int().nonnegative().max(32),
  })
  .strict();

export const ReviewedActionSchema = z.discriminatedUnion('action', [
  AltLifecycleReviewSchema,
  CreatePrepReviewSchema,
  CancelReviewSchema,
  AtomicFillReviewSchema,
]);

export const ReviewedTransactionCommandSchema = z
  .object({
    type: z.literal('SIGN_REVIEWED_TRANSACTION'),
    tabId: z.number().int().nonnegative(),
    origin: z
      .string()
      .url()
      .max(256)
      .refine((value) => {
        const url = new URL(value);
        return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value;
      }, 'Expected an exact HTTP(S) origin'),
    routeKey: z.string().url().max(2048),
    targetMint: SolanaAddressSchema,
    walletId: z.literal('standard:phantom'),
    address: SolanaAddressSchema,
    chain: z.enum(['solana:localnet', 'solana:devnet']),
    transactionBase64: Base64Schema,
    transactionKind: z.enum(['legacy', 'versioned']),
    timeoutMs: z.number().int().min(1_000).max(120_000).default(60_000),
    review: ReviewedActionSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (new URL(value.routeKey).origin !== value.origin) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['routeKey'],
        message: 'Route origin differs from the reviewed origin',
      });
    }
  });

export type ReviewedTransactionCommand = z.infer<typeof ReviewedTransactionCommandSchema>;

export type ValidatedReviewedTransaction = Readonly<{
  walletPayload: {
    walletId: 'standard:phantom';
    address: string;
    chain: 'solana:localnet' | 'solana:devnet';
    transactionBase64: string;
    transactionKind: 'legacy' | 'versioned';
  };
  action: ReviewedTransactionCommand['review']['action'];
  authorization: 'maker' | 'taker-owner';
  programId: string;
}>;

type RpcReview = Readonly<{
  rpcUrl: string;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
}>;

function reviewedAtomicInstructions(
  review: z.infer<typeof AtomicFillReviewSchema>,
): TransactionInstruction[] {
  return review.instructions.map(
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
}

function assertComputeBudgetPolicy(
  command: ReviewedTransactionCommand,
  transactionBytes: Uint8Array,
): void {
  const instructions =
    command.review.action === 'atomic_fill'
      ? reviewedAtomicInstructions(command.review)
      : Transaction.from(transactionBytes).instructions;
  for (const instruction of instructions) {
    if (instruction.programId.toBase58() !== COMPUTE_BUDGET_PROGRAM_ID) continue;
    const data = new Uint8Array(instruction.data);
    const tag = data[0];
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (tag === 0) {
      if (data.length !== 9) {
        throw new SolanaClientError('INTENT_MISMATCH', 'Compute budget instruction is malformed.');
      }
      const units = view.getUint32(1, true);
      const additionalFee = view.getUint32(5, true);
      if (additionalFee !== 0 || units > P0_MAX_COMPUTE_UNIT_LIMIT) {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Reviewed transactions forbid priority fees and compute limits above 1,400,000 CU.',
        );
      }
    } else if (tag === 2) {
      if (data.length !== 5) {
        throw new SolanaClientError('INTENT_MISMATCH', 'Compute unit limit is malformed.');
      }
      if (view.getUint32(1, true) > P0_MAX_COMPUTE_UNIT_LIMIT) {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Reviewed compute unit limit exceeds 1,400,000 CU.',
        );
      }
    } else if (tag === 3) {
      if (data.length !== 9) {
        throw new SolanaClientError('INTENT_MISMATCH', 'Compute unit price is malformed.');
      }
      if (view.getBigUint64(1, true) !== 0n) {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Reviewed transactions require a zero compute unit price.',
        );
      }
    }
  }
}

function assertCommonCommand(command: ReviewedTransactionCommand, nowUnix: bigint): Uint8Array {
  if (command.address !== command.review.payer) {
    throw new SolanaClientError(
      'WRONG_ACCOUNTS',
      'The confirmed wallet must be the reviewed transaction payer.',
    );
  }
  const bytes = base64ToBytes(command.transactionBase64);
  if (bytes.length > SOLANA_PACKET_DATA_SIZE) {
    throw new SolanaClientError(
      'TRANSACTION_TOO_LARGE',
      `Reviewed transaction exceeds the ${SOLANA_PACKET_DATA_SIZE}-byte packet limit.`,
    );
  }
  const offer = decodeCanonicalOffer(base64ToBytes(command.review.canonicalOfferBase64));
  if (offer.get[0].mint !== command.targetMint) {
    throw new SolanaClientError(
      'OWNER_MISMATCH',
      'Reviewed offer target differs from the active-page mint.',
    );
  }
  if (offer.programId !== command.review.programId) {
    throw new SolanaClientError(
      'DOMAIN_MISMATCH',
      'Reviewed program differs from the offer domain.',
    );
  }
  if (offer.clusterGenesisHash !== command.review.expectedClusterGenesisHash) {
    throw new SolanaClientError(
      'DOMAIN_MISMATCH',
      'Reviewed cluster genesis hash differs from the offer domain.',
    );
  }
  if (
    (command.review.action === 'alt_lifecycle' || command.review.action === 'create_prep') &&
    nowUnix >= BigInt(offer.expiryUnix)
  ) {
    throw new SolanaClientError(
      'OFFER_EXPIRED',
      'The offer expired before the reviewed maker preparation step.',
    );
  }
  const giveNftCount = offer.give.filter((leg) => leg.type === 'nft').length;
  if (giveNftCount < 1 || giveNftCount > P0_SAFE_MAX_GIVE_NFTS) {
    throw new SolanaClientError(
      'TRANSACTION_TOO_LARGE',
      `P0 reviewed workflows require 1..${P0_SAFE_MAX_GIVE_NFTS} give NFTs.`,
    );
  }
  if (command.review.action !== 'atomic_fill' && offer.maker !== command.review.payer) {
    throw new SolanaClientError(
      'OWNER_MISMATCH',
      'Maker action payer differs from the offer maker.',
    );
  }
  return bytes;
}

async function frozenAtomicLookup(
  command: ReviewedTransactionCommand,
  review: z.infer<typeof AtomicFillReviewSchema>,
  rpc: RpcReview | undefined,
): Promise<ReviewedAddressLookupTable> {
  if (!rpc?.rpcUrl) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_REQUIRED',
      'Atomic fill requires a complete frozen lookup snapshot and configured RPC.',
    );
  }
  const instructions = reviewedAtomicInstructions(review);
  const canonicalOffer = base64ToBytes(review.canonicalOfferBase64);
  const expected = deriveAtomicFillMakerKnownLookupAddresses({
    payer: review.payer,
    instructions,
    canonicalOffer,
  }).map((address) => address.toBase58());
  if (
    expected.length !== review.lookupTable.addresses.length ||
    expected.some((address, index) => address !== review.lookupTable.addresses[index])
  ) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup table contents violate the maker-known address policy.',
    );
  }
  return loadFrozenAddressLookupTableForSigning({
    rpcUrl: rpc.rpcUrl,
    snapshot: review.lookupTable,
    ...(rpc.signal === undefined ? {} : { signal: rpc.signal }),
    ...(rpc.fetch === undefined ? {} : { fetch: rpc.fetch }),
  });
}

async function assertAltLifecycleReview(
  command: ReviewedTransactionCommand,
  review: z.infer<typeof AltLifecycleReviewSchema>,
  transactionBytes: Uint8Array,
  signed: boolean,
): Promise<void> {
  if (command.transactionKind !== 'legacy') {
    throw new SolanaClientError('INTENT_MISMATCH', 'ALT lifecycle steps must use legacy messages.');
  }
  const canonicalOffer = base64ToBytes(review.canonicalOfferBase64);
  const expectedAddresses = await deriveOfferCreationAtomicFillLookupAddresses({
    programId: review.programId,
    expectedClusterGenesisHash: review.expectedClusterGenesisHash,
    canonicalOffer,
    targetNftAllowlist: review.targetNftAllowlist,
    giveNfts: review.giveNfts,
    ...(review.usdc === undefined ? {} : { usdc: review.usdc }),
  });
  const plan = deserializeFrozenAddressLookupTableLifecyclePlan(review.plan);
  if (!plan.payer.equals(new PublicKey(review.payer)) || !plan.authority.equals(plan.payer)) {
    throw new SolanaClientError(
      'WRONG_ACCOUNTS',
      'ALT payer and authority must be the reviewed maker.',
    );
  }
  if (
    expectedAddresses.length !== plan.addresses.length ||
    expectedAddresses.some((address, index) => !address.equals(plan.addresses[index]!))
  ) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'ALT lifecycle plan differs from the exact offer-derived address policy.',
    );
  }
  const step = plan.steps[review.stepIndex];
  if (!step) {
    throw new SolanaClientError('ADDRESS_LOOKUP_MISMATCH', 'ALT lifecycle step is out of range.');
  }
  const reviewed = {
    payer: plan.payer,
    recentBlockhash: review.recentBlockhash,
    instructions: step.instructions,
  };
  if (signed) validateSignedLegacyTransaction(transactionBytes, reviewed);
  else validateUnsignedLegacyTransaction(transactionBytes, reviewed);
}

async function assertCreateReview(
  command: ReviewedTransactionCommand,
  review: z.infer<typeof CreatePrepReviewSchema>,
  transactionBytes: Uint8Array,
  signed: boolean,
): Promise<void> {
  if (command.transactionKind !== 'legacy') {
    throw new SolanaClientError('INTENT_MISMATCH', 'Create preparation must use a legacy message.');
  }
  const reviewed = await buildReviewedDeskCreateOffer({
    programId: review.programId,
    expectedClusterGenesisHash: review.expectedClusterGenesisHash,
    canonicalOffer: base64ToBytes(review.canonicalOfferBase64),
    maker: review.payer,
    makerStateExists: review.makerStateExists,
    giveNfts: review.giveNfts.map((source) => ({
      source: source.source,
      mint: source.mint,
      ...(source.tokenProgram === undefined ? {} : { tokenProgram: source.tokenProgram }),
    })),
    ...(review.usdc === undefined
      ? {}
      : {
          usdc: {
            source: review.usdc.source,
            mint: review.usdc.mint,
            amountBaseUnits: review.usdc.amountBaseUnits,
            decimals: review.usdc.decimals,
            ...(review.usdc.tokenProgram === undefined
              ? {}
              : { tokenProgram: review.usdc.tokenProgram }),
          },
        }),
  });
  if (signed) {
    validateSignedReviewedDeskWorkflowTransaction(
      transactionBytes,
      reviewed,
      review.recentBlockhash,
    );
  } else {
    validateUnsignedReviewedDeskWorkflowTransaction(
      transactionBytes,
      reviewed,
      review.recentBlockhash,
    );
  }
}

async function assertCancelReview(
  command: ReviewedTransactionCommand,
  review: z.infer<typeof CancelReviewSchema>,
  transactionBytes: Uint8Array,
  signed: boolean,
): Promise<void> {
  if (command.transactionKind !== 'legacy') {
    throw new SolanaClientError('INTENT_MISMATCH', 'Cancellation must use a legacy message.');
  }
  const reviewed = await buildReviewedDeskCancelOffer({
    programId: review.programId,
    expectedClusterGenesisHash: review.expectedClusterGenesisHash,
    canonicalOffer: base64ToBytes(review.canonicalOfferBase64),
    maker: review.payer,
    ...(review.revokeSources === undefined ? {} : { revokeSources: review.revokeSources }),
  });
  if (signed) {
    validateSignedReviewedDeskWorkflowTransaction(
      transactionBytes,
      reviewed,
      review.recentBlockhash,
    );
  } else {
    validateUnsignedReviewedDeskWorkflowTransaction(
      transactionBytes,
      reviewed,
      review.recentBlockhash,
    );
  }
}

async function assertAtomicReview(
  command: ReviewedTransactionCommand,
  review: z.infer<typeof AtomicFillReviewSchema>,
  transactionBytes: Uint8Array,
  signed: boolean,
  nowUnix: bigint,
  rpc: RpcReview | undefined,
): Promise<void> {
  if (command.transactionKind !== 'versioned') {
    throw new SolanaClientError('INTENT_MISMATCH', 'Atomic fill must use a version-0 message.');
  }
  const canonicalOffer = base64ToBytes(review.canonicalOfferBase64);
  const offer = decodeCanonicalOffer(canonicalOffer);
  if (offer.taker !== null && offer.taker !== command.address) {
    throw new SolanaClientError('OWNER_MISMATCH', 'Offer is restricted to a different taker.');
  }
  if (nowUnix >= BigInt(offer.expiryUnix)) {
    throw new SolanaClientError('OFFER_EXPIRED', 'The offer expired before wallet signing.');
  }
  const makerSignature = base64ToBytes(review.makerSignatureBase64);
  const instructions = reviewedAtomicInstructions(review);
  const lookupTable = await frozenAtomicLookup(command, review, rpc);
  const reviewed = {
    payer: review.payer,
    recentBlockhash: review.recentBlockhash,
    instructions,
    programId: review.programId,
    canonicalOffer,
    makerSignature,
  };
  if (signed) {
    await validateSignedV0AtomicFillTransaction(transactionBytes, reviewed, lookupTable);
  } else {
    await validateUnsignedV0AtomicFillTransaction(transactionBytes, reviewed, lookupTable);
  }
}

async function validateActionBytes(
  command: ReviewedTransactionCommand,
  transactionBytes: Uint8Array,
  signed: boolean,
  nowUnix: bigint,
  rpc: RpcReview | undefined,
): Promise<void> {
  switch (command.review.action) {
    case 'alt_lifecycle':
      return assertAltLifecycleReview(command, command.review, transactionBytes, signed);
    case 'create_prep':
      return assertCreateReview(command, command.review, transactionBytes, signed);
    case 'cancel':
      return assertCancelReview(command, command.review, transactionBytes, signed);
    case 'atomic_fill':
      return assertAtomicReview(command, command.review, transactionBytes, signed, nowUnix, rpc);
  }
}

/** Exact action-specific pre-wallet semantic gate for unsigned transaction bytes. */
export async function validateReviewedTransactionCommand(
  raw: unknown,
  nowUnix = BigInt(Math.floor(Date.now() / 1_000)),
  rpc?: RpcReview,
): Promise<ValidatedReviewedTransaction> {
  const command = ReviewedTransactionCommandSchema.parse(raw);
  const transactionBytes = assertCommonCommand(command, nowUnix);
  assertComputeBudgetPolicy(command, transactionBytes);
  await validateActionBytes(command, transactionBytes, false, nowUnix, rpc);
  return {
    action: command.review.action,
    authorization: command.review.action === 'atomic_fill' ? 'taker-owner' : 'maker',
    programId: command.review.programId,
    walletPayload: {
      walletId: command.walletId,
      address: command.address,
      chain: command.chain,
      transactionBase64: command.transactionBase64,
      transactionKind: command.transactionKind,
    },
  };
}

/** Exact action-specific post-wallet semantic and required-signature gate. */
export async function validateSignedReviewedTransactionCommand(
  rawCommand: unknown,
  signedTransaction: Uint8Array,
  nowUnix = BigInt(Math.floor(Date.now() / 1_000)),
  rpc?: RpcReview,
): Promise<ValidatedReviewedTransaction> {
  const command = ReviewedTransactionCommandSchema.parse(rawCommand);
  assertCommonCommand(command, nowUnix);
  if (signedTransaction.length > SOLANA_PACKET_DATA_SIZE) {
    throw new SolanaClientError(
      'TRANSACTION_TOO_LARGE',
      `Signed transaction exceeds the ${SOLANA_PACKET_DATA_SIZE}-byte packet limit.`,
    );
  }
  assertComputeBudgetPolicy(command, signedTransaction);
  await validateActionBytes(command, signedTransaction, true, nowUnix, rpc);
  return {
    action: command.review.action,
    authorization: command.review.action === 'atomic_fill' ? 'taker-owner' : 'maker',
    programId: command.review.programId,
    walletPayload: {
      walletId: command.walletId,
      address: command.address,
      chain: command.chain,
      transactionBase64: command.transactionBase64,
      transactionKind: command.transactionKind,
    },
  };
}
