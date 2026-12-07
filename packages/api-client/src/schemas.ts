import {
  I64DecimalStringSchema,
  MarketplaceSlugSchema,
  OfferNoteSchema,
  PositiveU64DecimalStringSchema,
  SolanaAddressSchema,
  U64DecimalStringSchema,
  decodeBase58Bytes,
  encodeBase58,
} from '@desk/domain';
import { z } from 'zod';

export const OfferHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const OfferStatusSchema = z.enum([
  'draft',
  'open',
  'fill_pending',
  'accepted',
  'stale',
  'expired',
  'cancelled',
  'settled',
]);

const CanonicalSignatureBase58Schema = z
  .string()
  .min(64)
  .max(88)
  .refine((value) => {
    try {
      const bytes = decodeBase58Bytes(value, 64);
      return encodeBase58(bytes) === value;
    } catch {
      return false;
    }
  }, 'Expected a canonical base58 64-byte signature');

const MarketplaceSchema = MarketplaceSlugSchema;
const KNOWN_MARKETPLACE_ORIGINS: Readonly<Record<string, ReadonlySet<string>>> = {
  collector_crypt: new Set(['https://collectorcrypt.com', 'https://www.collectorcrypt.com']),
  phygitals: new Set(['https://phygitals.com', 'https://www.phygitals.com']),
};

function validateMarketplacePageUrl(
  presentation: {
    marketplace?: string | null | undefined;
    pageUrl?: string | null | undefined;
  },
  context: z.RefinementCtx,
): void {
  if (!presentation.pageUrl) return;
  if (!presentation.marketplace) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['marketplace'],
      message: 'marketplace is required when pageUrl is present',
    });
    return;
  }
  const parsed = new URL(presentation.pageUrl);
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['pageUrl'],
      message: 'pageUrl must be an HTTPS URL without embedded credentials',
    });
    return;
  }
  const pinnedOrigins = KNOWN_MARKETPLACE_ORIGINS[presentation.marketplace];
  if (pinnedOrigins !== undefined && !pinnedOrigins.has(parsed.origin)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['pageUrl'],
      message: 'pageUrl must use the selected marketplace HTTPS origin',
    });
  }
}

export const ApiErrorEnvelopeSchema = z
  .object({
    error: z
      .object({
        code: z.string().min(1),
        message: z.string(),
        retryable: z.boolean(),
        requestId: z.string().min(1),
        details: z.record(z.string(), z.unknown()),
      })
      .strict(),
  })
  .strict();
export type ApiErrorEnvelope = z.infer<typeof ApiErrorEnvelopeSchema>;

export const HealthResponseSchema = z.object({ status: z.literal('ok') }).strict();
export const ReadyResponseSchema = z
  .object({
    status: z.literal('ready'),
    checks: z.object({ database: z.literal('ready'), rpc: z.literal('ready') }).strict(),
  })
  .strict();

export const ProtocolConfigResponseSchema = z
  .object({
    chain: z.literal('solana'),
    cluster: z.enum(['localnet', 'devnet']),
    clusterGenesisHash: SolanaAddressSchema,
    programId: SolanaAddressSchema,
    usdcMint: SolanaAddressSchema,
    allowedTokenPrograms: z.array(SolanaAddressSchema).min(1),
    maxGiveNfts: z.number().int().nonnegative(),
    maxOfferTtlSeconds: z.number().int().positive(),
    feeBps: z.literal(0),
    commitment: z.enum(['confirmed', 'finalized']),
    finality: z.literal('finalized'),
  })
  .strict();

const NftAssetSchema = z
  .object({
    chain: z.literal('solana'),
    mint: SolanaAddressSchema,
    standard: z.literal('metaplex_nft'),
    tokenProgram: SolanaAddressSchema,
  })
  .strict();

const GiveLegSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('nft'), asset: NftAssetSchema }).strict(),
  z
    .object({
      type: z.literal('spl_token'),
      mint: SolanaAddressSchema,
      amount: PositiveU64DecimalStringSchema,
      decimals: z.number().int().min(0).max(255),
    })
    .strict(),
]);

const OfferValiditySchema = z
  .object({
    state: z.enum(['valid', 'invalid']),
    reason: z.string().nullable(),
    checkedSlot: U64DecimalStringSchema.nullable(),
  })
  .strict();

const OfferPresentationSchema = z
  .object({
    note: OfferNoteSchema.nullable(),
    marketplace: MarketplaceSchema.nullable(),
    pageUrl: z.string().url().nullable(),
  })
  .strict()
  .superRefine(validateMarketplacePageUrl);

export const LookupTableSnapshotSchema = z
  .object({
    address: SolanaAddressSchema,
    addresses: z.array(SolanaAddressSchema).min(1).max(256),
  })
  .strict()
  .superRefine((snapshot, context) => {
    const seen = new Set<string>();
    for (let index = 0; index < snapshot.addresses.length; index += 1) {
      const address = snapshot.addresses[index]!;
      if (seen.has(address)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['addresses', index],
          message: 'Lookup table addresses must be unique and retain exact order',
        });
      }
      seen.add(address);
    }
  });

export const OfferListItemSchema = z
  .object({
    offerHash: OfferHashSchema,
    maker: SolanaAddressSchema,
    taker: SolanaAddressSchema.nullable(),
    get: z.object({ type: z.literal('nft'), asset: NftAssetSchema }).strict(),
    give: z.array(GiveLegSchema).min(1),
    expiry: I64DecimalStringSchema,
    status: OfferStatusSchema,
    validity: OfferValiditySchema,
    presentation: OfferPresentationSchema,
    advisoryValues: z.null(),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const OfferListResponseSchema = z
  .object({ items: z.array(OfferListItemSchema), nextCursor: z.string().nullable() })
  .strict();

export const OfferDetailResponseSchema = OfferListItemSchema.extend({
  canonicalBytesBase64: z.string().min(1),
  makerSignatureBase58: z.string().min(64).max(88),
  sourceAccounts: z
    .object({
      giveNfts: z.array(
        z.object({ mint: SolanaAddressSchema, tokenAccount: SolanaAddressSchema }).strict(),
      ),
      usdcTokenAccount: SolanaAddressSchema.optional(),
    })
    .strict(),
  lookupTable: LookupTableSnapshotSchema.nullable(),
}).strict();

export const CreateOfferRequestSchema = z
  .object({
    canonicalBytesBase64: z.string().min(1),
    makerSignatureBase58: z.string().min(64).max(88),
    sourceAccounts: z
      .object({
        giveNfts: z.array(
          z.object({ mint: SolanaAddressSchema, tokenAccount: SolanaAddressSchema }).strict(),
        ),
        usdcTokenAccount: SolanaAddressSchema.optional(),
      })
      .strict(),
    lookupTable: LookupTableSnapshotSchema,
    presentation: z
      .object({
        note: OfferNoteSchema.optional(),
        marketplace: MarketplaceSchema.optional(),
        pageUrl: z.string().url().optional(),
      })
      .strict()
      .superRefine(validateMarketplacePageUrl)
      .optional(),
    idempotencyKey: z.string().uuid(),
  })
  .strict();

export const CreateOfferResponseSchema = z
  .object({
    offerHash: OfferHashSchema,
    status: OfferStatusSchema,
    validity: z
      .object({ chain: z.literal('valid'), checkedAt: z.string().datetime({ offset: true }) })
      .strict(),
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

const SignedIntentCommonSchema = z.object({
  intentVersion: z.literal(1),
  chain: z.literal('solana'),
  clusterGenesisHash: SolanaAddressSchema,
  programId: SolanaAddressSchema,
  signer: SolanaAddressSchema,
  issuedAtUnix: U64DecimalStringSchema,
  expiresAtUnix: U64DecimalStringSchema,
  nonce: z.string().uuid(),
  signatureBase58: CanonicalSignatureBase58Schema,
});

export const CancelObservationRequestSchema = SignedIntentCommonSchema.extend({
  action: z.literal('cancel_observation'),
  offerHash: OfferHashSchema,
  txSignature: CanonicalSignatureBase58Schema,
}).strict();

export const OfferAttemptRequestSchema = SignedIntentCommonSchema.extend({
  action: z.literal('offer_attempt'),
  offerHash: OfferHashSchema,
  txSignature: CanonicalSignatureBase58Schema,
  outcome: z.enum(['submitted', 'failed']),
  errorCode: z
    .string()
    .regex(/^[A-Z0-9_]{1,64}$/)
    .nullable(),
})
  .strict()
  .superRefine((request, context) => {
    if (request.outcome === 'submitted' && request.errorCode !== null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['errorCode'],
        message: 'Submitted attempts cannot include an error code',
      });
    }
  });

export const AssetPreferenceRequestSchema = SignedIntentCommonSchema.extend({
  action: z.literal('asset_preference'),
  mint: SolanaAddressSchema,
  acceptingOffers: z.boolean(),
}).strict();

const ObservationStatusResponseSchema = z
  .object({
    observation: z.literal('unverified'),
    txSignature: CanonicalSignatureBase58Schema,
    status: OfferStatusSchema,
    statusCommitment: z.enum(['processed', 'confirmed', 'finalized']).nullable(),
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const CancelObservationResponseSchema = ObservationStatusResponseSchema;

export const OfferAttemptResponseSchema = ObservationStatusResponseSchema.extend({
  attemptId: z.string().regex(/^[0-9a-f]{64}$/),
  state: z.enum(['client_submitted', 'client_failed']),
}).strict();

export const InboxItemSchema = OfferListItemSchema.extend({
  direction: z.enum(['inbound', 'outbound']),
}).strict();

export const InboxResponseSchema = z
  .object({ items: z.array(InboxItemSchema), nextCursor: z.string().nullable() })
  .strict();

export const AssetSchema = z
  .object({
    mint: SolanaAddressSchema,
    collectionMint: SolanaAddressSchema.nullable(),
    collectionVerified: z.boolean(),
    standard: z.string().min(1),
    tokenProgram: SolanaAddressSchema,
    metadataJson: z.unknown(),
    owner: SolanaAddressSchema.nullable(),
    ownerSlot: U64DecimalStringSchema.nullable(),
    capability: z.string().min(1),
    allowlisted: z.boolean(),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const AssetListResponseSchema = z
  .object({ items: z.array(AssetSchema), nextCursor: z.string().nullable() })
  .strict();

export const AssetPreferenceResponseSchema = z
  .object({
    owner: SolanaAddressSchema,
    mint: SolanaAddressSchema,
    acceptingOffers: z.boolean(),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const AssetPreferencesResponseSchema = z
  .object({ items: z.array(AssetPreferenceResponseSchema) })
  .strict();

export type OfferStatus = z.infer<typeof OfferStatusSchema>;
export type LookupTableSnapshot = z.infer<typeof LookupTableSnapshotSchema>;
export type InboxItem = z.infer<typeof InboxItemSchema>;
export type AssetItem = z.infer<typeof AssetSchema>;
export type ProtocolConfigResponse = z.infer<typeof ProtocolConfigResponseSchema>;
export type OfferListItem = z.infer<typeof OfferListItemSchema>;
export type OfferListResponse = z.infer<typeof OfferListResponseSchema>;
export type OfferDetailResponse = z.infer<typeof OfferDetailResponseSchema>;
export type CreateOfferRequest = z.infer<typeof CreateOfferRequestSchema>;
export type CreateOfferResponse = z.infer<typeof CreateOfferResponseSchema>;
export type CancelObservationRequest = z.infer<typeof CancelObservationRequestSchema>;
export type CancelObservationResponse = z.infer<typeof CancelObservationResponseSchema>;
export type OfferAttemptRequest = z.infer<typeof OfferAttemptRequestSchema>;
export type OfferAttemptResponse = z.infer<typeof OfferAttemptResponseSchema>;
export type InboxResponse = z.infer<typeof InboxResponseSchema>;
export type AssetListResponse = z.infer<typeof AssetListResponseSchema>;
export type AssetPreferenceRequest = z.infer<typeof AssetPreferenceRequestSchema>;
export type AssetPreferenceResponse = z.infer<typeof AssetPreferenceResponseSchema>;
export type AssetPreferencesResponse = z.infer<typeof AssetPreferencesResponseSchema>;
