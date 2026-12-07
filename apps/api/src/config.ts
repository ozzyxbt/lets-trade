import { SolanaAddressSchema } from '@desk/domain';
import { z } from 'zod';

export const CLASSIC_SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' as const;

const PositiveIntegerStringSchema = z
  .string()
  .regex(/^[1-9][0-9]*$/)
  .transform((value) => Number.parseInt(value, 10))
  .pipe(z.number().int().positive().safe());

export const ApiRuntimeConfigSchema = z
  .object({
    cluster: z.enum(['localnet', 'devnet']),
    clusterGenesisHash: SolanaAddressSchema,
    programId: SolanaAddressSchema,
    usdcMint: SolanaAddressSchema,
    // The current onchain transfer handler rejects Token-2022. Expanding this
    // tuple requires a coordinated program capability release and audit.
    allowedTokenPrograms: z.tuple([z.literal(CLASSIC_SPL_TOKEN_PROGRAM_ID)]),
    // Native Agave 2.3.0 evidence for the exact P0 v0/ALT transaction shows
    // N=2 at 1,143 bytes and N=3 at 1,258 bytes (> Solana's 1,232-byte packet
    // limit). A later protocol/client redesign needs new retained evidence
    // before this deployment boundary may increase.
    maxGiveNfts: z.number().int().min(1).max(2),
    maxOfferTtlSeconds: z.number().int().positive().max(31_536_000),
    idempotencyTtlSeconds: z.number().int().positive().max(604_800).default(86_400),
    offerRateLimitPerIpHour: z.number().int().positive().max(100_000).default(120),
    offerRateLimitPerMakerHour: z.number().int().positive().max(100_000).default(30),
    offerRateLimitPerAssetHour: z.number().int().positive().max(100_000).default(300),
    offerRateLimitPerMakerAssetHour: z.number().int().positive().max(10_000).default(10),
    allowedOrigins: z.array(z.string().min(1)),
    feeBps: z.literal(0).default(0),
    commitment: z.enum(['confirmed', 'finalized']).default('confirmed'),
    finality: z.literal('finalized').default('finalized'),
  })
  .strict();

export type ApiRuntimeConfig = z.infer<typeof ApiRuntimeConfigSchema>;

function required(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name];
  if (value === undefined || value.length === 0) throw new Error(`${name} is required`);
  return value;
}

export function loadApiRuntimeConfig(environment: NodeJS.ProcessEnv): ApiRuntimeConfig {
  return ApiRuntimeConfigSchema.parse({
    cluster: environment.SOLANA_CLUSTER,
    clusterGenesisHash: required(environment, 'SOLANA_GENESIS_HASH'),
    programId: required(environment, 'SOLANA_PROGRAM_ID'),
    usdcMint: required(environment, 'SOLANA_USDC_MINT'),
    allowedTokenPrograms: (
      environment.SOLANA_ALLOWED_TOKEN_PROGRAMS ?? CLASSIC_SPL_TOKEN_PROGRAM_ID
    )
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0),
    maxGiveNfts: PositiveIntegerStringSchema.parse(environment.MAX_GIVE_NFTS ?? '2'),
    maxOfferTtlSeconds: PositiveIntegerStringSchema.parse(
      environment.MAX_OFFER_TTL_SECONDS ?? '259200',
    ),
    idempotencyTtlSeconds: PositiveIntegerStringSchema.parse(
      environment.IDEMPOTENCY_TTL_SECONDS ?? '86400',
    ),
    offerRateLimitPerIpHour: PositiveIntegerStringSchema.parse(
      environment.RATE_LIMIT_OFFERS_PER_IP_HOUR ?? '120',
    ),
    offerRateLimitPerMakerHour: PositiveIntegerStringSchema.parse(
      environment.RATE_LIMIT_OFFERS_PER_MAKER_HOUR ?? '30',
    ),
    offerRateLimitPerAssetHour: PositiveIntegerStringSchema.parse(
      environment.RATE_LIMIT_OFFERS_PER_ASSET_HOUR ?? '300',
    ),
    offerRateLimitPerMakerAssetHour: PositiveIntegerStringSchema.parse(
      environment.RATE_LIMIT_OFFERS_PER_MAKER_ASSET_HOUR ?? '10',
    ),
    allowedOrigins: (environment.ALLOWED_ORIGINS ?? environment.EXTENSION_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0),
    feeBps: 0,
    commitment: environment.SOLANA_COMMITMENT ?? 'confirmed',
    finality: environment.SOLANA_FINALITY ?? 'finalized',
  });
}

export function publicProtocolConfig(config: ApiRuntimeConfig) {
  return {
    chain: 'solana' as const,
    cluster: config.cluster,
    clusterGenesisHash: config.clusterGenesisHash,
    programId: config.programId,
    usdcMint: config.usdcMint,
    allowedTokenPrograms: [...config.allowedTokenPrograms],
    maxGiveNfts: config.maxGiveNfts,
    maxOfferTtlSeconds: config.maxOfferTtlSeconds,
    feeBps: 0 as const,
    commitment: config.commitment,
    finality: config.finality,
  };
}
