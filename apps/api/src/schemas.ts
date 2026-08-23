import {
  OfferNoteSchema,
  SolanaAddressSchema,
  base64ToBytes,
  decodeBase58Bytes,
  encodeBase58,
} from '@desk/domain';
import { z } from 'zod';

const CanonicalBase64Schema = z
  .string()
  .min(1)
  .max(12_000)
  .refine((value) => {
    try {
      return base64ToBytes(value).length <= 8_192;
    } catch {
      return false;
    }
  }, 'Expected canonical RFC 4648 base64 no larger than 8192 bytes');

const Ed25519SignatureBase58Schema = z
  .string()
  .min(64)
  .max(88)
  .refine((value) => {
    try {
      const decoded = decodeBase58Bytes(value, 64);
      return encodeBase58(decoded) === value;
    } catch {
      return false;
    }
  }, 'Expected a canonical base58 Ed25519 signature');

const UuidV4Schema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

function isPlainTextNote(value: string): boolean {
  if (value.includes('<') || value.includes('>')) return false;
  return Array.from(value).every((character) => {
    const codePoint = character.codePointAt(0)!;
    return (
      codePoint === 9 ||
      codePoint === 10 ||
      codePoint === 13 ||
      (codePoint >= 32 && codePoint !== 127)
    );
  });
}

export const PlainTextOfferNoteSchema = OfferNoteSchema.refine(
  isPlainTextNote,
  'Note must be plain text without markup delimiters or control characters',
);

const MarketplaceSchema = z.enum(['collector_crypt', 'phygitals']);
const MARKETPLACE_ORIGINS: Readonly<
  Record<z.infer<typeof MarketplaceSchema>, ReadonlySet<string>>
> = {
  collector_crypt: new Set(['https://collectorcrypt.com', 'https://www.collectorcrypt.com']),
  phygitals: new Set(['https://phygitals.com', 'https://www.phygitals.com']),
};

const MarketplacePresentationSchema = z
  .object({
    note: PlainTextOfferNoteSchema.optional(),
    marketplace: MarketplaceSchema.optional(),
    pageUrl: z.string().url().max(2048).optional(),
  })
  .strict()
  .superRefine((presentation, context) => {
    if (!presentation.pageUrl) return;
    if (!presentation.marketplace) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['marketplace'],
        message: 'marketplace is required when pageUrl is present',
      });
      return;
    }
    const origin = new URL(presentation.pageUrl).origin;
    if (!MARKETPLACE_ORIGINS[presentation.marketplace].has(origin)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pageUrl'],
        message: 'pageUrl must use the selected marketplace HTTPS origin',
      });
    }
  });

export const SourceNftAccountSchema = z
  .object({ mint: SolanaAddressSchema, tokenAccount: SolanaAddressSchema })
  .strict();

export const SourceAccountsSchema = z
  .object({
    giveNfts: z.array(SourceNftAccountSchema).max(64),
    usdcTokenAccount: SolanaAddressSchema.optional(),
  })
  .strict();

export type SourceAccounts = z.infer<typeof SourceAccountsSchema>;

export const CreateOfferRequestSchema = z
  .object({
    canonicalBytesBase64: CanonicalBase64Schema,
    makerSignatureBase58: Ed25519SignatureBase58Schema,
    sourceAccounts: SourceAccountsSchema,
    presentation: MarketplacePresentationSchema.optional(),
    idempotencyKey: UuidV4Schema,
  })
  .strict();

export type CreateOfferRequest = z.infer<typeof CreateOfferRequestSchema>;

export const ListOffersQuerySchema = z
  .object({
    chain: z.literal('solana'),
    mint: SolanaAddressSchema,
    status: z
      .enum([
        'draft',
        'open',
        'fill_pending',
        'accepted',
        'stale',
        'expired',
        'cancelled',
        'settled',
      ])
      .default('open'),
    cursor: z.string().min(1).max(1024).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const OfferHashParameterSchema = z
  .object({ offerHash: z.string().regex(/^[0-9a-f]{64}$/) })
  .strict();
