import { PublicKey } from '@solana/web3.js';
import { z } from 'zod';

import {
  CLASSIC_SPL_TOKEN_PROGRAM_ID,
  KNOWN_CAPABILITIES,
  SCAFFOLD_PROGRAM_ID,
} from './constants.js';

function canonicalAddress(value: string): boolean {
  try {
    return new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
}

export const SolanaAddressSchema = z.string().refine(canonicalAddress, 'Invalid Solana address');

export const ExpectedAllowlistEntrySchema = z
  .object({
    kind: z.union([z.literal(0), z.literal(1)]),
    key: SolanaAddressSchema,
    capabilities: z.number().int().min(0).max(KNOWN_CAPABILITIES),
    active: z.boolean(),
  })
  .strict();

export const DeploymentExpectationSchema = z
  .object({
    cluster: z.enum(['localnet', 'devnet']),
    genesisHash: SolanaAddressSchema,
    programId: SolanaAddressSchema,
    admin: SolanaAddressSchema,
    upgradeAuthority: SolanaAddressSchema.nullable(),
    usdcMint: SolanaAddressSchema,
    usdcDecimals: z.number().int().min(1).max(18),
    usdcClassification: z.enum(['test', 'circle_devnet']),
    usdcProvenance: z
      .object({
        authority: z.literal('circle'),
        sourceUrl: z.string().url().startsWith('https://developers.circle.com/'),
        mint: SolanaAddressSchema,
      })
      .strict()
      .nullable(),
    maxGiveNfts: z.number().int().positive().max(65_535),
    allowedTokenPrograms: z.tuple([z.literal(CLASSIC_SPL_TOKEN_PROGRAM_ID.toBase58())]),
    allowlist: z.array(ExpectedAllowlistEntrySchema),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.cluster === 'devnet' && value.programId === SCAFFOLD_PROGRAM_ID) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Devnet verification rejects the repository scaffold program id',
        path: ['programId'],
      });
    }
    if (value.cluster === 'localnet' && value.usdcClassification !== 'test') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Localnet USDC classification must be test',
        path: ['usdcClassification'],
      });
    }
    if (value.usdcClassification === 'circle_devnet') {
      if (value.cluster !== 'devnet') {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'circle_devnet classification is only valid on devnet',
          path: ['usdcClassification'],
        });
      }
      if (value.usdcProvenance === null || value.usdcProvenance.mint !== value.usdcMint) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'circle_devnet requires pinned Circle provenance for the exact mint',
          path: ['usdcProvenance'],
        });
      }
    } else if (value.usdcProvenance !== null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Test USDC must not claim Circle provenance',
        path: ['usdcProvenance'],
      });
    }
    const entries = new Set<string>();
    for (const [index, entry] of value.allowlist.entries()) {
      const identity = `${entry.kind}:${entry.key}`;
      if (entries.has(identity)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Duplicate allowlist identity',
          path: ['allowlist', index],
        });
      }
      entries.add(identity);
      if ((entry.capabilities & ~KNOWN_CAPABILITIES) !== 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Unknown allowlist capability',
          path: ['allowlist', index, 'capabilities'],
        });
      }
    }
  });

export type ExpectedAllowlistEntry = z.infer<typeof ExpectedAllowlistEntrySchema>;
export type DeploymentExpectation = z.infer<typeof DeploymentExpectationSchema>;

const VerifierEnvironmentSchema = z
  .object({
    DESK_VERIFY_CLUSTER: z.enum(['localnet', 'devnet']),
    DESK_VERIFY_RPC_URL: z.string().url(),
    DESK_VERIFY_GENESIS_HASH: SolanaAddressSchema,
    DESK_VERIFY_PROGRAM_ID: SolanaAddressSchema,
    DESK_VERIFY_ADMIN: SolanaAddressSchema,
    DESK_VERIFY_UPGRADE_AUTHORITY: z.union([SolanaAddressSchema, z.literal('none')]),
    DESK_VERIFY_USDC_MINT: SolanaAddressSchema,
    DESK_VERIFY_USDC_DECIMALS: z.string().regex(/^(?:[1-9]|1[0-8])$/),
    DESK_VERIFY_USDC_CLASSIFICATION: z.enum(['test', 'circle_devnet']),
    DESK_VERIFY_USDC_PROVENANCE_JSON: z.string().min(1).optional(),
    DESK_VERIFY_MAX_GIVE_NFTS: z.string().regex(/^[1-9][0-9]{0,4}$/),
    DESK_VERIFY_ALLOWED_TOKEN_PROGRAMS: z.literal(CLASSIC_SPL_TOKEN_PROGRAM_ID.toBase58()),
    DESK_VERIFY_ALLOWLIST_JSON: z.string().min(1),
    DESK_VERIFY_PROGRAM_ARTIFACT: z.string().min(1).optional(),
    DESK_VERIFY_IDL: z.string().min(1).optional(),
    DESK_VERIFY_EVIDENCE_OUT: z.string().min(1).optional(),
  })
  .strict();

export type DeploymentVerifierConfig = Readonly<{
  rpcUrl: string;
  expected: DeploymentExpectation;
  artifactPath?: string;
  idlPath?: string;
  evidenceOutputPath?: string;
}>;

const ENVIRONMENT_KEYS = new Set(Object.keys(VerifierEnvironmentSchema.shape));
const OPTIONAL_EMPTY_ENVIRONMENT_KEYS = new Set([
  'DESK_VERIFY_USDC_PROVENANCE_JSON',
  'DESK_VERIFY_PROGRAM_ARTIFACT',
  'DESK_VERIFY_IDL',
  'DESK_VERIFY_EVIDENCE_OUT',
]);

function validateRpcUrl(cluster: 'localnet' | 'devnet', value: string): void {
  const url = new URL(value);
  if (url.username.length > 0 || url.password.length > 0) {
    throw new Error('DESK_VERIFY_RPC_URL must not contain URL credentials');
  }
  if (cluster === 'devnet' && url.protocol !== 'https:') {
    throw new Error('Devnet verification requires an HTTPS RPC URL');
  }
  const localHost =
    url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (
    cluster === 'localnet' &&
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && localHost)
  ) {
    throw new Error('Localnet HTTP RPC must use a loopback host');
  }
}

export function loadDeploymentVerifierConfig(
  environment: NodeJS.ProcessEnv,
): DeploymentVerifierConfig {
  const scopedEntries = Object.entries(environment).filter(
    ([key, value]) =>
      key.startsWith('DESK_VERIFY_') && !(value === '' && OPTIONAL_EMPTY_ENVIRONMENT_KEYS.has(key)),
  );
  const unknown = scopedEntries.map(([key]) => key).filter((key) => !ENVIRONMENT_KEYS.has(key));
  if (unknown.length > 0)
    throw new Error(`Unknown verifier environment variable(s): ${unknown.sort().join(', ')}`);
  const raw = VerifierEnvironmentSchema.parse(Object.fromEntries(scopedEntries));
  validateRpcUrl(raw.DESK_VERIFY_CLUSTER, raw.DESK_VERIFY_RPC_URL);

  let parsedAllowlist: unknown;
  try {
    parsedAllowlist = JSON.parse(raw.DESK_VERIFY_ALLOWLIST_JSON) as unknown;
  } catch (cause) {
    throw new Error('DESK_VERIFY_ALLOWLIST_JSON must be valid JSON', { cause });
  }
  let parsedUsdcProvenance: unknown = null;
  if (raw.DESK_VERIFY_USDC_PROVENANCE_JSON !== undefined) {
    try {
      parsedUsdcProvenance = JSON.parse(raw.DESK_VERIFY_USDC_PROVENANCE_JSON) as unknown;
    } catch (cause) {
      throw new Error('DESK_VERIFY_USDC_PROVENANCE_JSON must be valid JSON', { cause });
    }
  }

  const expected = DeploymentExpectationSchema.parse({
    cluster: raw.DESK_VERIFY_CLUSTER,
    genesisHash: raw.DESK_VERIFY_GENESIS_HASH,
    programId: raw.DESK_VERIFY_PROGRAM_ID,
    admin: raw.DESK_VERIFY_ADMIN,
    upgradeAuthority:
      raw.DESK_VERIFY_UPGRADE_AUTHORITY === 'none' ? null : raw.DESK_VERIFY_UPGRADE_AUTHORITY,
    usdcMint: raw.DESK_VERIFY_USDC_MINT,
    usdcDecimals: Number.parseInt(raw.DESK_VERIFY_USDC_DECIMALS, 10),
    usdcClassification: raw.DESK_VERIFY_USDC_CLASSIFICATION,
    usdcProvenance: parsedUsdcProvenance,
    maxGiveNfts: Number.parseInt(raw.DESK_VERIFY_MAX_GIVE_NFTS, 10),
    allowedTokenPrograms: [raw.DESK_VERIFY_ALLOWED_TOKEN_PROGRAMS],
    allowlist: parsedAllowlist,
  });

  return {
    rpcUrl: raw.DESK_VERIFY_RPC_URL,
    expected,
    ...(raw.DESK_VERIFY_PROGRAM_ARTIFACT === undefined
      ? {}
      : { artifactPath: raw.DESK_VERIFY_PROGRAM_ARTIFACT }),
    ...(raw.DESK_VERIFY_IDL === undefined ? {} : { idlPath: raw.DESK_VERIFY_IDL }),
    ...(raw.DESK_VERIFY_EVIDENCE_OUT === undefined
      ? {}
      : { evidenceOutputPath: raw.DESK_VERIFY_EVIDENCE_OUT }),
  };
}
