import { z } from 'zod';

import { decodeBase58Bytes } from './base58.js';
import {
  I64DecimalStringSchema,
  I64InputSchema,
  PositiveU64DecimalStringSchema,
  PositiveU64InputSchema,
  U64DecimalStringSchema,
  U64InputSchema,
} from './integers.js';

export const CANONICAL_OFFER_SCHEMA_VERSION = 1 as const;
export const MAX_CANONICAL_GIVE_NFTS = 0xffff;

function decodesTo32Bytes(value: string): boolean {
  try {
    decodeBase58Bytes(value, 32);
    return true;
  } catch {
    return false;
  }
}

export const SolanaAddressSchema = z.string().min(32).max(44).refine(decodesTo32Bytes, {
  message: 'Expected a base58 value that decodes to exactly 32 bytes',
});

export const SaltHexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'Expected 32 bytes as lowercase hexadecimal');

export const CanonicalNftLegSchema = z
  .object({
    type: z.literal('nft'),
    mint: SolanaAddressSchema,
    tokenProgram: SolanaAddressSchema,
    amount: z.literal('1'),
  })
  .strict();

export const CanonicalUsdcLegJsonSchema = z
  .object({
    type: z.literal('spl_token'),
    mint: SolanaAddressSchema,
    amountBaseUnits: PositiveU64DecimalStringSchema,
  })
  .strict();

export const CanonicalUsdcLegSchema = z
  .object({
    type: z.literal('spl_token'),
    mint: SolanaAddressSchema,
    amountBaseUnits: PositiveU64InputSchema,
  })
  .strict();

const canonicalGiveLegJsonSchema = z.discriminatedUnion('type', [
  CanonicalNftLegSchema,
  CanonicalUsdcLegJsonSchema,
]);

const canonicalGiveLegSchema = z.discriminatedUnion('type', [
  CanonicalNftLegSchema,
  CanonicalUsdcLegSchema,
]);

type InvariantOffer = {
  readonly get: readonly [{ readonly mint: string }];
  readonly give: readonly {
    readonly type: 'nft' | 'spl_token';
    readonly mint: string;
  }[];
};

function addOfferInvariantIssues(offer: InvariantOffer, context: z.RefinementCtx): void {
  let nftCount = 0;
  let usdcCount = 0;
  const seenMints = new Map<string, readonly (string | number)[]>();
  seenMints.set(offer.get[0].mint, ['get', 0, 'mint']);

  for (let index = 0; index < offer.give.length; index += 1) {
    const leg = offer.give[index]!;
    if (leg.type === 'nft') nftCount += 1;
    else usdcCount += 1;

    const previousPath = seenMints.get(leg.mint);
    if (previousPath !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Mint duplicates ${previousPath.join('.')}`,
        path: ['give', index, 'mint'],
      });
    } else {
      seenMints.set(leg.mint, ['give', index, 'mint']);
    }
  }

  if (nftCount > MAX_CANONICAL_GIVE_NFTS) {
    context.addIssue({
      code: z.ZodIssueCode.too_big,
      type: 'array',
      maximum: MAX_CANONICAL_GIVE_NFTS,
      inclusive: true,
      exact: false,
      message: `At most ${MAX_CANONICAL_GIVE_NFTS} give NFTs can be encoded`,
      path: ['give'],
    });
  }

  if (usdcCount > 1) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'At most one USDC leg is allowed',
      path: ['give'],
    });
  }
}

const canonicalOfferJsonObject = z
  .object({
    version: z.literal(CANONICAL_OFFER_SCHEMA_VERSION),
    chain: z.literal('solana'),
    clusterGenesisHash: SolanaAddressSchema,
    programId: SolanaAddressSchema,
    maker: SolanaAddressSchema,
    taker: SolanaAddressSchema.nullable(),
    get: z.tuple([CanonicalNftLegSchema]),
    give: z
      .array(canonicalGiveLegJsonSchema)
      .min(1)
      .max(MAX_CANONICAL_GIVE_NFTS + 1),
    expiryUnix: I64DecimalStringSchema,
    nonce: U64DecimalStringSchema,
    salt: SaltHexSchema,
  })
  .strict();

const canonicalOfferObject = z
  .object({
    version: z.literal(CANONICAL_OFFER_SCHEMA_VERSION),
    chain: z.literal('solana'),
    clusterGenesisHash: SolanaAddressSchema,
    programId: SolanaAddressSchema,
    maker: SolanaAddressSchema,
    taker: SolanaAddressSchema.nullable(),
    get: z.tuple([CanonicalNftLegSchema]),
    give: z
      .array(canonicalGiveLegSchema)
      .min(1)
      .max(MAX_CANONICAL_GIVE_NFTS + 1),
    expiryUnix: I64InputSchema,
    nonce: U64InputSchema,
    salt: SaltHexSchema,
  })
  .strict();

export const CanonicalOfferJsonSchema =
  canonicalOfferJsonObject.superRefine(addOfferInvariantIssues);

/**
 * Runtime input schema. Economic integers may be bigint or canonical decimal
 * strings, are never accepted as JS numbers, and normalize to strings.
 */
export const CanonicalOfferSchema = canonicalOfferObject.superRefine(addOfferInvariantIssues);

export type CanonicalNftLeg = z.infer<typeof CanonicalNftLegSchema>;
export type CanonicalUsdcLeg = z.output<typeof CanonicalUsdcLegSchema>;
export type CanonicalOffer = z.output<typeof CanonicalOfferSchema>;
export type CanonicalOfferInput = z.input<typeof CanonicalOfferSchema>;
export type CanonicalOfferJson = z.infer<typeof CanonicalOfferJsonSchema>;

function hasWellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export const OfferNoteSchema = z
  .string()
  .refine(hasWellFormedUtf16, 'Note must contain well-formed Unicode')
  .refine((value) => Array.from(value).length <= 140, {
    message: 'Note must contain at most 140 Unicode characters',
  });

export const MarketplaceSlugSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,63}$/,
    'Marketplace identifier must be 1-64 lowercase alphanumeric, underscore, or hyphen characters',
  );

export const OfferPresentationSchema = z
  .object({
    note: OfferNoteSchema.optional(),
    marketplace: MarketplaceSlugSchema.optional(),
    pageUrl: z.string().url().optional(),
  })
  .strict();

export const OfferEnvelopeJsonSchema = z
  .object({
    canonical: CanonicalOfferJsonSchema,
    presentation: OfferPresentationSchema.optional(),
  })
  .strict();

export type OfferEnvelopeJson = z.infer<typeof OfferEnvelopeJsonSchema>;
