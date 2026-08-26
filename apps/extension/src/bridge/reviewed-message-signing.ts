import { encodeSignedIntent, type SignedIntentPayload } from '@desk/api-client';
import {
  base64ToBytes,
  bytesEqual,
  bytesToBase64,
  bytesToHex,
  decodeBase58Bytes,
  decodeCanonicalOffer,
  encodeCanonicalOffer,
  hashCanonicalOffer,
  SolanaAddressSchema,
} from '@desk/domain';
import { createOfferSignatureEnvelope, SolanaClientError } from '@desk/solana-client';
import { z } from 'zod';

import { P0_SAFE_MAX_GIVE_NFTS } from './reviewed-signing';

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

const ExactOriginSchema = z
  .string()
  .url()
  .max(256)
  .refine((value) => {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value;
  }, 'Expected an exact HTTP(S) origin');

const WalletPageBindingShape = {
  tabId: z.number().int().nonnegative(),
  origin: ExactOriginSchema,
  routeKey: z.string().url().max(2048),
  targetMint: SolanaAddressSchema,
  address: SolanaAddressSchema,
  chain: z.enum(['solana:localnet', 'solana:devnet']),
} as const;
const WorkflowIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);

function refineRouteOrigin(
  value: { origin: string; routeKey: string },
  context: z.RefinementCtx,
): void {
  if (new URL(value.routeKey).origin !== value.origin) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['routeKey'],
      message: 'Route origin differs from the reviewed origin',
    });
  }
}

export const ReviewedOfferSigningCommandSchema = z
  .object({
    type: z.literal('SIGN_REVIEWED_OFFER'),
    ...WalletPageBindingShape,
    programId: SolanaAddressSchema,
    expectedClusterGenesisHash: SolanaAddressSchema,
    canonicalOfferBase64: Base64Schema,
    createPrepWorkflowId: WorkflowIdSchema,
    altWorkflowId: WorkflowIdSchema,
    lookupTable: z
      .object({
        address: SolanaAddressSchema,
        addresses: z.array(SolanaAddressSchema).min(1).max(256),
      })
      .strict(),
    timeoutMs: z.number().int().min(1_000).max(120_000).default(60_000),
  })
  .strict()
  .superRefine(refineRouteOrigin);

export type ReviewedOfferSigningCommand = z.infer<typeof ReviewedOfferSigningCommandSchema>;

const CanonicalUnixSchema = z
  .string()
  .regex(/^(?:0|[1-9][0-9]*)$/)
  .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n, 'Unix value exceeds i64');
const OfferHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const TransactionSignatureSchema = z.string().refine((value) => {
  try {
    decodeBase58Bytes(value, 64);
    return true;
  } catch {
    return false;
  }
}, 'Expected a canonical base58 Ed25519 signature');

const ApiIntentCommonShape = {
  intentVersion: z.literal(1),
  chain: z.literal('solana'),
  clusterGenesisHash: SolanaAddressSchema,
  programId: SolanaAddressSchema,
  signer: SolanaAddressSchema,
  issuedAtUnix: CanonicalUnixSchema,
  expiresAtUnix: CanonicalUnixSchema,
  nonce: z.string().uuid(),
} as const;

const CancelObservationIntentSchema = z
  .object({
    ...ApiIntentCommonShape,
    action: z.literal('cancel_observation'),
    offerHash: OfferHashSchema,
    canonicalOfferBase64: Base64Schema,
    txSignature: TransactionSignatureSchema,
  })
  .strict();

const OfferAttemptIntentSchema = z
  .object({
    ...ApiIntentCommonShape,
    action: z.literal('offer_attempt'),
    offerHash: OfferHashSchema,
    canonicalOfferBase64: Base64Schema,
    txSignature: TransactionSignatureSchema,
    outcome: z.enum(['submitted', 'failed']),
    errorCode: z
      .string()
      .regex(/^[A-Z0-9_]{1,64}$/)
      .nullable(),
  })
  .strict();

const AssetPreferenceIntentSchema = z
  .object({
    ...ApiIntentCommonShape,
    action: z.literal('asset_preference'),
    mint: SolanaAddressSchema,
    acceptingOffers: z.boolean(),
  })
  .strict();

export const ReviewedApiIntentSchema = z
  .discriminatedUnion('action', [
    CancelObservationIntentSchema,
    OfferAttemptIntentSchema,
    AssetPreferenceIntentSchema,
  ])
  .superRefine((value, context) => {
    if (
      value.action === 'offer_attempt' &&
      value.outcome === 'submitted' &&
      value.errorCode !== null
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['errorCode'],
        message: 'Submitted attempts cannot include an error code',
      });
    }
  });

export const ReviewedApiIntentSigningCommandSchema = z
  .object({
    type: z.literal('SIGN_REVIEWED_API_INTENT'),
    ...WalletPageBindingShape,
    intent: ReviewedApiIntentSchema,
    workflowId: WorkflowIdSchema.optional(),
    timeoutMs: z.number().int().min(1_000).max(120_000).default(60_000),
  })
  .strict()
  .superRefine((value, context) => {
    refineRouteOrigin(value, context);
    if (value.intent.action === 'asset_preference' && value.workflowId !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['workflowId'],
        message: 'Asset preferences do not use a transaction workflow',
      });
    }
    if (value.intent.action !== 'asset_preference' && value.workflowId === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['workflowId'],
        message: 'Lifecycle intents require their exact transaction workflow',
      });
    }
  });

export type ReviewedApiIntentSigningCommand = z.infer<typeof ReviewedApiIntentSigningCommandSchema>;

/** API-only observations/preferences remain recordable while settlement is paused. */
export function reviewedMessageAllowsPausedProtocol(
  command:
    | Pick<ReviewedOfferSigningCommand, 'type'>
    | {
        type: ReviewedApiIntentSigningCommand['type'];
        intent: Pick<ReviewedApiIntentSigningCommand['intent'], 'action'>;
      },
): boolean {
  if (command.type === 'SIGN_REVIEWED_OFFER') return false;
  switch (command.intent.action) {
    case 'offer_attempt':
    case 'cancel_observation':
    case 'asset_preference':
      return true;
  }
}

export type ValidatedReviewedMessage = Readonly<{
  expectedAddress: string;
  message: Uint8Array;
  messageBase64: string;
  programId: string;
  expectedClusterGenesisHash: string;
}>;

function assertCanonicalOfferResource(input: {
  canonicalOfferBase64: string;
  expectedOfferHash?: string;
  expectedMint: string;
  expectedProgramId: string;
  expectedClusterGenesisHash: string;
}): Promise<ReturnType<typeof decodeCanonicalOffer>> {
  return (async () => {
    const bytes = base64ToBytes(input.canonicalOfferBase64);
    const offer = decodeCanonicalOffer(bytes);
    if (!bytesEqual(bytes, encodeCanonicalOffer(offer))) {
      throw new SolanaClientError('INTENT_MISMATCH', 'Offer bytes are not canonical.');
    }
    if (
      offer.get[0].mint !== input.expectedMint ||
      offer.programId !== input.expectedProgramId ||
      offer.clusterGenesisHash !== input.expectedClusterGenesisHash
    ) {
      throw new SolanaClientError(
        'DOMAIN_MISMATCH',
        'Signed resource differs from the reviewed page or protocol domain.',
      );
    }
    if (input.expectedOfferHash !== undefined) {
      const hash = bytesToHex(await hashCanonicalOffer(offer));
      if (hash !== input.expectedOfferHash) {
        throw new SolanaClientError('INVALID_OFFER_HASH', 'Signed intent offer hash is incorrect.');
      }
    }
    return offer;
  })();
}

export async function validateReviewedOfferSigningCommand(
  raw: unknown,
  nowUnix = BigInt(Math.floor(Date.now() / 1_000)),
): Promise<ValidatedReviewedMessage & { offerHash: string }> {
  const command = ReviewedOfferSigningCommandSchema.parse(raw);
  const offer = await assertCanonicalOfferResource({
    canonicalOfferBase64: command.canonicalOfferBase64,
    expectedMint: command.targetMint,
    expectedProgramId: command.programId,
    expectedClusterGenesisHash: command.expectedClusterGenesisHash,
  });
  if (offer.maker !== command.address) {
    throw new SolanaClientError('OWNER_MISMATCH', 'Confirmed session is not the offer maker.');
  }
  const giveNftCount = offer.give.filter((leg) => leg.type === 'nft').length;
  if (giveNftCount < 1 || giveNftCount > P0_SAFE_MAX_GIVE_NFTS) {
    throw new SolanaClientError(
      'TRANSACTION_TOO_LARGE',
      `Desk composer offers require 1..${P0_SAFE_MAX_GIVE_NFTS} NFTs in P0.`,
    );
  }
  if (nowUnix >= BigInt(offer.expiryUnix)) {
    throw new SolanaClientError('OFFER_EXPIRED', 'Offer expired before maker signing.');
  }
  const offerHashBytes = await hashCanonicalOffer(offer);
  const message = createOfferSignatureEnvelope(offerHashBytes);
  return {
    expectedAddress: command.address,
    message,
    messageBase64: bytesToBase64(message),
    programId: command.programId,
    expectedClusterGenesisHash: command.expectedClusterGenesisHash,
    offerHash: bytesToHex(offerHashBytes),
  };
}

function withoutCanonicalOffer(
  intent: z.infer<typeof ReviewedApiIntentSchema>,
): SignedIntentPayload {
  if (intent.action === 'asset_preference') return intent;
  const common = {
    intentVersion: intent.intentVersion,
    chain: intent.chain,
    clusterGenesisHash: intent.clusterGenesisHash,
    programId: intent.programId,
    signer: intent.signer,
    offerHash: intent.offerHash,
    txSignature: intent.txSignature,
    issuedAtUnix: intent.issuedAtUnix,
    expiresAtUnix: intent.expiresAtUnix,
    nonce: intent.nonce,
  } as const;
  return intent.action === 'cancel_observation'
    ? { ...common, action: intent.action }
    : {
        ...common,
        action: intent.action,
        outcome: intent.outcome,
        errorCode: intent.errorCode,
      };
}

export async function validateReviewedApiIntentSigningCommand(
  raw: unknown,
  nowUnix = BigInt(Math.floor(Date.now() / 1_000)),
): Promise<ValidatedReviewedMessage & { intent: SignedIntentPayload }> {
  const command = ReviewedApiIntentSigningCommandSchema.parse(raw);
  const intent = command.intent;
  if (intent.signer !== command.address) {
    throw new SolanaClientError('OWNER_MISMATCH', 'Signed intent signer differs from the session.');
  }
  const issuedAt = BigInt(intent.issuedAtUnix);
  const expiresAt = BigInt(intent.expiresAtUnix);
  if (
    expiresAt <= issuedAt ||
    expiresAt - issuedAt > 300n ||
    issuedAt > nowUnix + 30n ||
    nowUnix >= expiresAt ||
    nowUnix - issuedAt > 300n
  ) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Signed API intent time window is invalid or exceeds 300 seconds.',
    );
  }

  if (intent.action === 'asset_preference') {
    if (intent.mint !== command.targetMint) {
      throw new SolanaClientError(
        'OWNER_MISMATCH',
        'Asset preference differs from the active-page mint.',
      );
    }
  } else {
    const offer = await assertCanonicalOfferResource({
      canonicalOfferBase64: intent.canonicalOfferBase64,
      expectedOfferHash: intent.offerHash,
      expectedMint: command.targetMint,
      expectedProgramId: intent.programId,
      expectedClusterGenesisHash: intent.clusterGenesisHash,
    });
    if (intent.action === 'cancel_observation' && offer.maker !== command.address) {
      throw new SolanaClientError(
        'OWNER_MISMATCH',
        'Only the reviewed offer maker may sign a cancel observation.',
      );
    }
    if (
      intent.action === 'offer_attempt' &&
      offer.taker !== null &&
      offer.taker !== command.address
    ) {
      throw new SolanaClientError(
        'OWNER_MISMATCH',
        'Offer attempt signer differs from the restricted taker.',
      );
    }
  }

  const signedIntent = withoutCanonicalOffer(intent);
  const message = encodeSignedIntent(signedIntent);
  return {
    expectedAddress: command.address,
    message,
    messageBase64: bytesToBase64(message),
    programId: intent.programId,
    expectedClusterGenesisHash: intent.clusterGenesisHash,
    intent: signedIntent,
  };
}
