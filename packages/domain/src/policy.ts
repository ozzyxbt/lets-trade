import { z } from 'zod';

import { I64InputSchema, U64InputSchema } from './integers.js';
import {
  MAX_CANONICAL_GIVE_NFTS,
  CanonicalOfferSchema,
  SolanaAddressSchema,
  type CanonicalOffer,
  type CanonicalOfferInput,
} from './schemas.js';

export const CanonicalOfferPolicySchema = z
  .object({
    clusterGenesisHash: SolanaAddressSchema,
    programId: SolanaAddressSchema,
    usdcMint: SolanaAddressSchema,
    allowedTokenPrograms: z.array(SolanaAddressSchema).min(1).optional(),
    maxGiveNfts: z.number().int().min(0).max(MAX_CANONICAL_GIVE_NFTS),
    minNonce: U64InputSchema,
    nowUnix: I64InputSchema,
    maxExpiryWindowSeconds: U64InputSchema,
  })
  .strict();

export type CanonicalOfferPolicy = z.output<typeof CanonicalOfferPolicySchema>;
export type CanonicalOfferPolicyInput = z.input<typeof CanonicalOfferPolicySchema>;

export type CanonicalOfferPolicyViolationCode =
  | 'cluster_mismatch'
  | 'program_mismatch'
  | 'usdc_mint_mismatch'
  | 'token_program_not_allowed'
  | 'give_nft_limit_exceeded'
  | 'nonce_below_minimum'
  | 'expiry_not_future'
  | 'expiry_window_exceeded';

export type CanonicalOfferPolicyViolation = {
  readonly code: CanonicalOfferPolicyViolationCode;
  readonly path: readonly (string | number)[];
  readonly message: string;
};

export class CanonicalOfferPolicyError extends Error {
  public readonly violations: readonly CanonicalOfferPolicyViolation[];

  public constructor(violations: readonly CanonicalOfferPolicyViolation[]) {
    super(violations.map((violation) => violation.message).join('; '));
    this.name = 'CanonicalOfferPolicyError';
    this.violations = violations;
  }
}

/**
 * Validates context-dependent creation rules that cannot safely live in a
 * timeless wire schema (cluster config, chain clock, and maker min nonce).
 */
export function getCanonicalOfferPolicyViolations(
  offerInput: CanonicalOfferInput,
  policyInput: CanonicalOfferPolicyInput,
): CanonicalOfferPolicyViolation[] {
  const offer = CanonicalOfferSchema.parse(offerInput);
  const policy = CanonicalOfferPolicySchema.parse(policyInput);
  const violations: CanonicalOfferPolicyViolation[] = [];

  if (offer.clusterGenesisHash !== policy.clusterGenesisHash) {
    violations.push({
      code: 'cluster_mismatch',
      path: ['clusterGenesisHash'],
      message: 'Offer cluster genesis hash does not match protocol config',
    });
  }
  if (offer.programId !== policy.programId) {
    violations.push({
      code: 'program_mismatch',
      path: ['programId'],
      message: 'Offer program id does not match protocol config',
    });
  }

  const usdc = offer.give.find((leg) => leg.type === 'spl_token');
  if (usdc !== undefined && usdc.mint !== policy.usdcMint) {
    violations.push({
      code: 'usdc_mint_mismatch',
      path: ['give', offer.give.indexOf(usdc), 'mint'],
      message: 'USDC mint does not match protocol config',
    });
  }

  if (policy.allowedTokenPrograms !== undefined) {
    const allowed = new Set(policy.allowedTokenPrograms);
    const nftLegs = [offer.get[0], ...offer.give.filter((leg) => leg.type === 'nft')];
    for (const leg of nftLegs) {
      if (!allowed.has(leg.tokenProgram)) {
        violations.push({
          code: 'token_program_not_allowed',
          path: ['tokenProgram'],
          message: `NFT token program ${leg.tokenProgram} is not allowed`,
        });
      }
    }
  }

  const giveNftCount = offer.give.filter((leg) => leg.type === 'nft').length;
  if (giveNftCount > policy.maxGiveNfts) {
    violations.push({
      code: 'give_nft_limit_exceeded',
      path: ['give'],
      message: `Offer has ${giveNftCount} give NFTs; protocol maximum is ${policy.maxGiveNfts}`,
    });
  }

  if (BigInt(offer.nonce) < BigInt(policy.minNonce)) {
    violations.push({
      code: 'nonce_below_minimum',
      path: ['nonce'],
      message: "Offer nonce is below the maker state's minimum nonce",
    });
  }

  const expiry = BigInt(offer.expiryUnix);
  const now = BigInt(policy.nowUnix);
  if (expiry <= now) {
    violations.push({
      code: 'expiry_not_future',
      path: ['expiryUnix'],
      message: 'Offer expiry must be strictly after the current chain time',
    });
  } else if (expiry > now + BigInt(policy.maxExpiryWindowSeconds)) {
    violations.push({
      code: 'expiry_window_exceeded',
      path: ['expiryUnix'],
      message: 'Offer expiry exceeds the server policy window',
    });
  }

  return violations;
}

export function validateCanonicalOfferPolicy(
  offerInput: CanonicalOfferInput,
  policyInput: CanonicalOfferPolicyInput,
): CanonicalOffer {
  const offer = CanonicalOfferSchema.parse(offerInput);
  const violations = getCanonicalOfferPolicyViolations(offer, policyInput);
  if (violations.length > 0) throw new CanonicalOfferPolicyError(violations);
  return offer;
}
