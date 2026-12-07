import {
  MarketplaceSlugSchema,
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

export const Ed25519SignatureBase58Schema = z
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

export const UuidV4Schema = z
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

const MarketplaceSchema = MarketplaceSlugSchema;
const KNOWN_MARKETPLACE_ORIGINS: Readonly<Record<string, ReadonlySet<string>>> = {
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

export type LookupTableSnapshot = z.infer<typeof LookupTableSnapshotSchema>;

export const CreateOfferRequestSchema = z
  .object({
    canonicalBytesBase64: CanonicalBase64Schema,
    makerSignatureBase58: Ed25519SignatureBase58Schema,
    sourceAccounts: SourceAccountsSchema,
    lookupTable: LookupTableSnapshotSchema,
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

export const MintParameterSchema = z.object({ mint: SolanaAddressSchema }).strict();

const CanonicalUnixSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n, 'Unix value exceeds i64');

const TransactionSignatureSchema = Ed25519SignatureBase58Schema;

const SignedIntentCommon = {
  intentVersion: z.literal(1),
  chain: z.literal('solana'),
  clusterGenesisHash: SolanaAddressSchema,
  programId: SolanaAddressSchema,
  signer: SolanaAddressSchema,
  issuedAtUnix: CanonicalUnixSchema,
  expiresAtUnix: CanonicalUnixSchema,
  nonce: UuidV4Schema,
  signatureBase58: Ed25519SignatureBase58Schema,
} as const;

export const CancelObservationRequestSchema = z
  .object({
    ...SignedIntentCommon,
    action: z.literal('cancel_observation'),
    offerHash: z.string().regex(/^[0-9a-f]{64}$/),
    txSignature: TransactionSignatureSchema,
  })
  .strict();

export const OfferAttemptRequestSchema = z
  .object({
    ...SignedIntentCommon,
    action: z.literal('offer_attempt'),
    offerHash: z.string().regex(/^[0-9a-f]{64}$/),
    txSignature: TransactionSignatureSchema,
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

export const AssetPreferenceRequestSchema = z
  .object({
    ...SignedIntentCommon,
    action: z.literal('asset_preference'),
    mint: SolanaAddressSchema,
    acceptingOffers: z.boolean(),
  })
  .strict();

export const InboxQuerySchema = z
  .object({
    address: SolanaAddressSchema,
    cursor: z.string().min(1).max(1024).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

const CollectionsQueryParamSchema = z
  .string()
  .min(32)
  .max(1024)
  .transform((value) =>
    value
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  )
  .pipe(z.array(SolanaAddressSchema).min(1).max(20))
  .transform((addresses) => [...new Set(addresses)]);

export const ListAssetsQuerySchema = z
  .object({
    owner: SolanaAddressSchema,
    allowlisted: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    collections: CollectionsQueryParamSchema.optional(),
    cursor: z.string().min(1).max(1024).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const AssetPreferencesQuerySchema = z.object({ address: SolanaAddressSchema }).strict();

export type CancelObservationRequest = z.infer<typeof CancelObservationRequestSchema>;
export type OfferAttemptRequest = z.infer<typeof OfferAttemptRequestSchema>;
export type AssetPreferenceRequest = z.infer<typeof AssetPreferenceRequestSchema>;
