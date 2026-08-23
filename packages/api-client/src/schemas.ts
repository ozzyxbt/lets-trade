import {
  I64DecimalStringSchema,
  OfferNoteSchema,
  PositiveU64DecimalStringSchema,
  SolanaAddressSchema,
  U64DecimalStringSchema,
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

const MarketplaceSchema = z.enum(['collector_crypt', 'phygitals']);
const MARKETPLACE_ORIGINS: Readonly<
  Record<z.infer<typeof MarketplaceSchema>, ReadonlySet<string>>
> = {
  collector_crypt: new Set(['https://collectorcrypt.com', 'https://www.collectorcrypt.com']),
  phygitals: new Set(['https://phygitals.com', 'https://www.phygitals.com']),
};

function validateMarketplacePageUrl(
  presentation: {
    marketplace?: 'collector_crypt' | 'phygitals' | null | undefined;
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
  if (!MARKETPLACE_ORIGINS[presentation.marketplace].has(new URL(presentation.pageUrl).origin)) {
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
        details: z.record(z.unknown()),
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

export type ProtocolConfigResponse = z.infer<typeof ProtocolConfigResponseSchema>;
export type OfferListItem = z.infer<typeof OfferListItemSchema>;
export type OfferListResponse = z.infer<typeof OfferListResponseSchema>;
export type OfferDetailResponse = z.infer<typeof OfferDetailResponseSchema>;
export type CreateOfferRequest = z.infer<typeof CreateOfferRequestSchema>;
export type CreateOfferResponse = z.infer<typeof CreateOfferResponseSchema>;
