import { z } from 'zod';

import { ExpectedAllowlistEntrySchema, SolanaAddressSchema } from './config.js';

export const DEPLOYMENT_EVIDENCE_V1_REQUIRED_CHECK_IDS = [
  'allowlist.all-layouts',
  'allowlist.exact-set',
  'allowlist.expected-nonempty',
  'allowlist.pda-policy',
  'artifact.idl.address',
  'artifact.idl.instruction-discriminators',
  'artifact.idl.instructions',
  'artifact.idl.name',
  'artifact.idl.present',
  'artifact.idl.protocol-config-discriminator',
  'artifact.idl.raw-json',
  'artifact.idl.raw-present',
  'artifact.program-padding',
  'artifact.program-prefix',
  'artifact.program.present',
  'cluster.genesis',
  'config.account-layout',
  'config.account-owner-executable',
  'config.admin',
  'config.bump',
  'config.fee-bps',
  'config.genesis-expected',
  'config.genesis-rpc',
  'config.max-give-nfts',
  'config.paused',
  'config.token-program-count',
  'config.token-program-slot-0',
  'config.token-program-slot-1',
  'config.usdc-mint',
  'program.account-layout',
  'program.account-owner-executable',
  'program.programdata-link',
  'programdata.account-layout',
  'programdata.account-owner-executable',
  'programdata.slot-bound',
  'programdata.upgrade-authority',
  'rpc.allowlist-stable',
  'rpc.block-time',
  'rpc.core-stable',
  'rpc.finalized-window-order',
  'usdc.account-layout',
  'usdc.account-owner-executable',
  'usdc.classification',
  'usdc.decimals',
  'usdc.fungible-supply',
  'usdc.initialized',
  'usdc.provenance',
] as const;

const MUTABLE_AUTHORITY_CHECK_ID = 'programdata.authority-is-admin';

export const VerificationCheckSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9_.-]+$/),
    passed: z.boolean(),
    expected: z.string().nullable(),
    observed: z.string().nullable(),
    message: z.string().min(1),
  })
  .strict();

const ObservedProgramSchema = z
  .object({
    programDataAddress: SolanaAddressSchema,
    upgradeAuthority: SolanaAddressSchema.nullable(),
    lastDeployOrUpgradeSlot: z.string().regex(/^[0-9]+$/),
    deployedProgramBytesLength: z.number().int().positive(),
    deployedProgramBytesSha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

const ObservedConfigSchema = z
  .object({
    admin: SolanaAddressSchema,
    paused: z.boolean(),
    feeBps: z.number().int().nonnegative(),
    usdcMint: SolanaAddressSchema,
    clusterGenesisHash: SolanaAddressSchema,
    allowedTokenPrograms: z.tuple([SolanaAddressSchema, SolanaAddressSchema]),
    allowedTokenProgramCount: z.number().int().nonnegative(),
    maxGiveNfts: z.number().int().nonnegative(),
    bump: z.number().int().min(0).max(255),
  })
  .strict();

const ObservedUsdcMintSchema = z
  .object({
    supply: z.string().regex(/^[0-9]+$/),
    decimals: z.number().int().min(0).max(255),
    initialized: z.boolean(),
  })
  .strict();

const ObservedAllowlistSchema = ExpectedAllowlistEntrySchema.extend({
  address: SolanaAddressSchema,
  addedBy: SolanaAddressSchema,
  bump: z.number().int().min(0).max(255),
}).strict();

const ObservedArtifactsSchema = z
  .object({
    localProgramBytesLength: z.number().int().positive().nullable(),
    localProgramBytesSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    idlSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
  })
  .strict();

export const DeploymentEvidenceSchema = z
  .object({
    schemaVersion: z.literal(1),
    verifier: z.literal('@desk/deployment-verifier'),
    observedAt: z.string().datetime({ offset: true }),
    cluster: z.enum(['localnet', 'devnet']),
    programId: SolanaAddressSchema,
    usdcClassification: z.enum(['test', 'circle_devnet']),
    usdcProvenance: z
      .object({
        authority: z.literal('circle'),
        sourceUrl: z.string().url().startsWith('https://developers.circle.com/'),
        mint: SolanaAddressSchema,
      })
      .strict()
      .nullable(),
    finalizedSlot: z
      .string()
      .regex(/^[0-9]+$/)
      .nullable(),
    finalizedSlotRange: z
      .object({ first: z.string().regex(/^[0-9]+$/), last: z.string().regex(/^[0-9]+$/) })
      .strict()
      .nullable(),
    finalizedBlockTime: z
      .string()
      .regex(/^-?[0-9]+$/)
      .nullable(),
    passed: z.boolean(),
    checks: z.array(VerificationCheckSchema).min(1),
    observed: z
      .object({
        genesisHash: SolanaAddressSchema.nullable(),
        program: ObservedProgramSchema.nullable(),
        protocolConfig: ObservedConfigSchema.nullable(),
        usdcMint: ObservedUsdcMintSchema.nullable(),
        allowlist: z.array(ObservedAllowlistSchema),
        artifacts: ObservedArtifactsSchema,
      })
      .strict(),
  })
  .strict()
  .superRefine((value, context) => {
    const checkIds = new Set(value.checks.map((check) => check.id));
    if (checkIds.size !== value.checks.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'check ids must be unique',
        path: ['checks'],
      });
    }
    const allPassed = value.checks.every((check) => check.passed);
    if (value.passed !== allPassed) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'passed must equal the conjunction of all checks',
        path: ['passed'],
      });
    }
    if (
      value.passed &&
      (value.finalizedSlot === null ||
        value.finalizedSlotRange === null ||
        value.finalizedBlockTime === null)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'passing evidence requires a finalized slot and its block time',
        path: ['finalizedSlot'],
      });
    }
    if (
      value.finalizedSlotRange !== null &&
      (BigInt(value.finalizedSlotRange.first) > BigInt(value.finalizedSlotRange.last) ||
        value.finalizedSlot !== value.finalizedSlotRange.last)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'finalized slot must be the closing slot of an ordered range',
        path: ['finalizedSlotRange'],
      });
    }
    if (
      (value.usdcClassification === 'circle_devnet' && value.usdcProvenance === null) ||
      (value.usdcClassification === 'test' && value.usdcProvenance !== null)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'USDC provenance must match its declared classification',
        path: ['usdcProvenance'],
      });
    }
    if (value.usdcClassification === 'circle_devnet' && value.cluster !== 'devnet') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'circle_devnet evidence is only valid for the devnet cluster',
        path: ['cluster'],
      });
    }
    if (
      value.usdcProvenance !== null &&
      value.observed.protocolConfig !== null &&
      value.usdcProvenance.mint !== value.observed.protocolConfig.usdcMint
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'USDC provenance mint must match the observed ProtocolConfig USDC mint',
        path: ['usdcProvenance', 'mint'],
      });
    }
    if (value.passed) {
      const requiredCheckIds = [
        ...DEPLOYMENT_EVIDENCE_V1_REQUIRED_CHECK_IDS,
        ...(value.observed.program?.upgradeAuthority === null ? [] : [MUTABLE_AUTHORITY_CHECK_ID]),
      ].sort();
      const actualCheckIds = value.checks.map((check) => check.id).sort();
      if (JSON.stringify(actualCheckIds) !== JSON.stringify(requiredCheckIds)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'passing evidence must contain exactly the required schema-v1 checks',
          path: ['checks'],
        });
      }
      if (
        value.observed.genesisHash === null ||
        value.observed.program === null ||
        value.observed.protocolConfig === null ||
        value.observed.usdcMint === null ||
        value.observed.artifacts.localProgramBytesLength === null ||
        value.observed.artifacts.localProgramBytesSha256 === null ||
        value.observed.artifacts.idlSha256 === null ||
        value.observed.allowlist.length === 0
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'passing evidence requires complete non-null observed deployment facts',
          path: ['observed'],
        });
      }
      if (
        value.observed.protocolConfig !== null &&
        value.observed.genesisHash !== null &&
        value.observed.protocolConfig.clusterGenesisHash !== value.observed.genesisHash
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'passing evidence contains incoherent protocol observations',
          path: ['observed', 'protocolConfig'],
        });
      }
      if (value.observed.protocolConfig !== null) {
        const identities = new Set<string>();
        const addresses = new Set<string>();
        for (const entry of value.observed.allowlist) {
          identities.add(`${entry.kind}:${entry.key}`);
          addresses.add(entry.address);
          if (
            entry.addedBy !== value.observed.protocolConfig.admin ||
            (entry.active && (entry.capabilities & 1) !== 1)
          ) {
            context.addIssue({
              code: z.ZodIssueCode.custom,
              message: 'passing evidence contains incoherent allowlist observations',
              path: ['observed', 'allowlist'],
            });
            break;
          }
        }
        if (
          identities.size !== value.observed.allowlist.length ||
          addresses.size !== value.observed.allowlist.length
        ) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'passing evidence contains duplicate allowlist observations',
            path: ['observed', 'allowlist'],
          });
        }
      }
    }
  });

export type VerificationCheck = z.infer<typeof VerificationCheckSchema>;
export type DeploymentEvidence = z.infer<typeof DeploymentEvidenceSchema>;
