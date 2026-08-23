import { SolanaAddressSchema } from '@desk/domain';
import { z } from 'zod';

const SECRET_NAME_FRAGMENTS = [
  'ADMIN',
  'KEYPAIR',
  'PASSWORD',
  'PRIVATE',
  'SECRET',
  'SEED',
  'TOKEN',
  'WEBHOOK',
] as const;

const DecimalIntegerSchema = z.string().regex(/^\d+$/, 'Expected an unsigned decimal integer');
const PositivePortSchema = DecimalIntegerSchema.transform(Number).pipe(
  z.number().int().min(1).max(65_535),
);
const NonNegativeIntegerSchema = DecimalIntegerSchema.transform(Number).pipe(
  z.number().int().nonnegative(),
);
const PositiveIntegerSchema = DecimalIntegerSchema.transform(Number).pipe(
  z.number().int().positive(),
);

function commaSeparatedOrigins(value: string, context: z.RefinementCtx): string[] {
  const origins = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (origins.length === 0) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'At least one origin is required' });
    return z.NEVER;
  }
  for (const origin of origins) {
    try {
      const parsed = new URL(origin);
      if (!['chrome-extension:', 'http:', 'https:'].includes(parsed.protocol)) {
        throw new Error('unsupported origin protocol');
      }
      const normalizedOrigin =
        parsed.protocol === 'chrome-extension:'
          ? `${parsed.protocol}//${parsed.host}`
          : parsed.origin;
      if (normalizedOrigin !== origin || (parsed.pathname !== '' && parsed.pathname !== '/')) {
        throw new Error('origin must not include a path');
      }
    } catch {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Invalid extension origin: ${origin}`,
      });
      return z.NEVER;
    }
  }
  return origins;
}

export const ServerEnvironmentSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']),
    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']),
    PORT: PositivePortSchema,
    DATABASE_URL: z
      .string()
      .url()
      .refine((value) => value.startsWith('postgres'), {
        message: 'DATABASE_URL must use PostgreSQL',
      }),
    SOLANA_CLUSTER: z.enum(['localnet', 'devnet']),
    SOLANA_RPC_HTTP: z.string().url(),
    SOLANA_RPC_WS: z.string().url(),
    SOLANA_GENESIS_HASH: SolanaAddressSchema,
    SOLANA_PROGRAM_ID: SolanaAddressSchema,
    SOLANA_USDC_MINT: SolanaAddressSchema,
    SOLANA_COMMITMENT: z.enum(['processed', 'confirmed', 'finalized']),
    SOLANA_FINALITY: z.enum(['confirmed', 'finalized']),
    API_PUBLIC_URL: z.string().url(),
    EXTENSION_ALLOWED_ORIGINS: z.string().transform(commaSeparatedOrigins),
    ENABLE_BROWSER_NOTIFICATIONS: z.enum(['true', 'false']).transform((value) => value === 'true'),
    MAX_GIVE_NFTS: PositiveIntegerSchema,
    MAX_OFFER_TTL_SECONDS: PositiveIntegerSchema,
    RATE_LIMIT_OFFERS_PER_IP_HOUR: PositiveIntegerSchema,
    RATE_LIMIT_OFFERS_PER_MAKER_HOUR: PositiveIntegerSchema,
    RATE_LIMIT_OFFERS_PER_ASSET_HOUR: PositiveIntegerSchema,
    RATE_LIMIT_OFFERS_PER_MAKER_ASSET_HOUR: PositiveIntegerSchema,
    RPC_PROVIDER_API_KEY: z.string().optional(),
    RPC_WEBHOOK_SECRET: z.string().optional(),
    SOLANA_ADMIN_KEYPAIR: z.string().optional(),
    POSTGRES_DB: z.string().min(1).optional(),
    POSTGRES_USER: z.string().min(1).optional(),
    POSTGRES_PASSWORD: z.string().min(1).optional(),
    POSTGRES_PORT: PositivePortSchema.optional(),
    COLLECTOR_CRYPT_HOSTS: z.string().optional(),
    PHYGITALS_HOSTS: z.string().optional(),
  })
  .passthrough()
  .superRefine((environment, context) => {
    if (environment.SOLANA_FINALITY === 'confirmed' && environment.NODE_ENV === 'production') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SOLANA_FINALITY'],
        message: 'Production finality must be finalized',
      });
    }
    if (environment.MAX_GIVE_NFTS > 0xffff) {
      context.addIssue({
        code: z.ZodIssueCode.too_big,
        type: 'number',
        maximum: 0xffff,
        inclusive: true,
        exact: false,
        path: ['MAX_GIVE_NFTS'],
        message: 'MAX_GIVE_NFTS exceeds the canonical u16 layout',
      });
    }
  });

export const ExtensionBuildEnvironmentSchema = z
  .object({
    WXT_PUBLIC_API_URL: z.string().url(),
    WXT_PUBLIC_SOLANA_CLUSTER: z.enum(['localnet', 'devnet']),
    WXT_PUBLIC_SOLANA_RPC_HTTP: z.string().url(),
    WXT_PUBLIC_PROGRAM_ID: SolanaAddressSchema,
    WXT_PUBLIC_PRODUCT_NAME: z.string().trim().min(1).max(60).optional(),
    ENABLE_BROWSER_NOTIFICATIONS: z.enum(['true', 'false']).optional(),
  })
  .passthrough();

export type ServerEnvironment = z.output<typeof ServerEnvironmentSchema>;
export type ExtensionBuildEnvironment = z.output<typeof ExtensionBuildEnvironmentSchema>;

export function findPublicSecretNames(
  environment: Readonly<Record<string, string | undefined>>,
): string[] {
  return Object.keys(environment).filter(
    (name) =>
      name.startsWith('WXT_PUBLIC_') &&
      SECRET_NAME_FRAGMENTS.some((fragment) => name.includes(fragment)),
  );
}

export function parseServerEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): ServerEnvironment {
  const leakedNames = findPublicSecretNames(environment);
  if (leakedNames.length > 0) {
    throw new Error(`Refusing public secret-like environment names: ${leakedNames.join(', ')}`);
  }
  return ServerEnvironmentSchema.parse(environment);
}

export function parseExtensionBuildEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): ExtensionBuildEnvironment {
  const leakedNames = findPublicSecretNames(environment);
  if (leakedNames.length > 0) {
    throw new Error(`Refusing public secret-like environment names: ${leakedNames.join(', ')}`);
  }
  return ExtensionBuildEnvironmentSchema.parse(environment);
}

export { NonNegativeIntegerSchema };
