import type { IndexedChainEvent } from '@desk/db';
import {
  decodeBase58Bytes,
  encodeBase58,
  I64DecimalStringSchema,
  SolanaAddressSchema,
  U64DecimalStringSchema,
} from '@desk/domain';
import { z } from 'zod';

const OfferHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const SignatureSchema = z
  .string()
  .min(64)
  .max(88)
  .refine((value) => {
    try {
      return encodeBase58(decodeBase58Bytes(value, 64)) === value;
    } catch {
      return false;
    }
  });

const EventPositionSchema = z.object({
  programId: SolanaAddressSchema,
  txSignature: SignatureSchema,
  instructionIndex: z.number().int().nonnegative(),
  eventIndex: z.number().int().nonnegative(),
  slot: U64DecimalStringSchema,
  commitment: z.enum(['processed', 'confirmed', 'finalized']),
  observedAt: z.string().datetime({ offset: true }),
});

const FillEvidenceSchema = z
  .object({
    accountType: z.literal('fill_receipt'),
    offerHash: OfferHashSchema,
    verifiedOwnerProgram: SolanaAddressSchema,
    verified: z.literal(true),
  })
  .strict();

const CancelEvidenceSchema = z
  .object({
    accountType: z.literal('cancel_receipt'),
    offerHash: OfferHashSchema,
    verifiedOwnerProgram: SolanaAddressSchema,
    verified: z.literal(true),
  })
  .strict();

const MakerStateEvidenceSchema = z
  .object({
    accountType: z.literal('maker_state'),
    maker: SolanaAddressSchema,
    minNonce: U64DecimalStringSchema,
    verifiedOwnerProgram: SolanaAddressSchema,
    verified: z.literal(true),
  })
  .strict();

const RawPayloadSchema = z.discriminatedUnion('name', [
  z
    .object({
      name: z.literal('OfferSettledV1'),
      offerHash: OfferHashSchema,
      maker: SolanaAddressSchema,
      taker: SolanaAddressSchema,
      getMint: SolanaAddressSchema,
      giveMints: z.array(SolanaAddressSchema),
      usdcMint: SolanaAddressSchema,
      usdcAmount: U64DecimalStringSchema,
      feeBps: z.number().int().min(0).max(10_000),
      filledAt: I64DecimalStringSchema,
      evidence: FillEvidenceSchema.nullable(),
    })
    .strict(),
  z
    .object({
      name: z.literal('OfferCancelledV1'),
      offerHash: OfferHashSchema,
      maker: SolanaAddressSchema,
      cancelledAt: I64DecimalStringSchema,
      evidence: CancelEvidenceSchema.nullable(),
    })
    .strict(),
  z
    .object({
      name: z.literal('MakerStateInitialized'),
      maker: SolanaAddressSchema,
      evidence: MakerStateEvidenceSchema.nullable(),
    })
    .strict(),
  z
    .object({
      name: z.literal('MakerMinNonceAdvanced'),
      maker: SolanaAddressSchema,
      previousMinNonce: U64DecimalStringSchema,
      newMinNonce: U64DecimalStringSchema,
      evidence: MakerStateEvidenceSchema.nullable(),
    })
    .strict(),
  z
    .object({
      name: z.literal('AllowlistEntryUpdated'),
      key: SolanaAddressSchema,
      kind: z.union([z.literal(0), z.literal(1)]),
      capabilities: z.number().int().min(0).max(65_535),
      active: z.boolean(),
      admin: SolanaAddressSchema,
      accountVerified: z.boolean(),
    })
    .strict(),
  z
    .object({
      name: z.literal('ProtocolInitialized'),
      admin: SolanaAddressSchema,
      clusterGenesisHash: SolanaAddressSchema,
      usdcMint: SolanaAddressSchema,
      maxGiveNfts: z.number().int().min(0).max(65_535),
      feeBps: z.number().int().min(0).max(10_000),
      configAccountVerified: z.boolean(),
    })
    .strict(),
  z
    .object({
      name: z.literal('ProtocolPauseChanged'),
      admin: SolanaAddressSchema,
      paused: z.boolean(),
      configAccountVerified: z.boolean(),
    })
    .strict(),
]);

export const RawProgramEventSchema = EventPositionSchema.extend({
  event: RawPayloadSchema,
}).strict();
export type RawProgramEvent = z.infer<typeof RawProgramEventSchema>;

export class ProgramEventDecodeError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ProgramEventDecodeError';
  }
}

function base(raw: RawProgramEvent, expectedProgramId: string) {
  return {
    txSignature: raw.txSignature,
    instructionIndex: raw.instructionIndex,
    eventIndex: raw.eventIndex,
    slot: raw.slot,
    commitment: raw.commitment,
    programIdVerified: raw.programId === expectedProgramId,
    observedAt: raw.observedAt,
  } as const;
}

function makerStateEvidenceMatches(
  evidence: z.infer<typeof MakerStateEvidenceSchema> | null,
  expectedProgramId: string,
  maker: string,
  minNonce: string,
): boolean {
  return (
    evidence !== null &&
    evidence.maker === maker &&
    BigInt(evidence.minNonce) >= BigInt(minNonce) &&
    evidence.verifiedOwnerProgram === expectedProgramId
  );
}

/** Normalizes decoded Anchor event fields plus independently verified account evidence. */
export function normalizeProgramEvent(
  input: unknown,
  expectedProgramId: string,
): IndexedChainEvent {
  const raw = RawProgramEventSchema.parse(input);
  if (raw.programId !== expectedProgramId) {
    throw new ProgramEventDecodeError('Event program id does not match the configured program');
  }
  const common = base(raw, expectedProgramId);
  switch (raw.event.name) {
    case 'OfferSettledV1':
      return {
        ...common,
        kind: 'offer_settled_v1',
        offerHash: raw.event.offerHash,
        maker: raw.event.maker,
        taker: raw.event.taker,
        getMint: raw.event.getMint,
        giveMints: raw.event.giveMints,
        usdcMint: raw.event.usdcMint,
        usdcAmount: raw.event.usdcAmount,
        feeBps: raw.event.feeBps,
        filledAt: raw.event.filledAt,
        fillReceiptVerified:
          raw.event.evidence !== null &&
          raw.event.evidence.offerHash === raw.event.offerHash &&
          raw.event.evidence.verifiedOwnerProgram === expectedProgramId,
      };
    case 'OfferCancelledV1':
      return {
        ...common,
        kind: 'offer_cancelled_v1',
        offerHash: raw.event.offerHash,
        maker: raw.event.maker,
        cancelledAt: raw.event.cancelledAt,
        cancelReceiptVerified:
          raw.event.evidence !== null &&
          raw.event.evidence.offerHash === raw.event.offerHash &&
          raw.event.evidence.verifiedOwnerProgram === expectedProgramId,
      };
    case 'MakerStateInitialized':
      return {
        ...common,
        kind: 'maker_state_initialized_v1',
        maker: raw.event.maker,
        makerStateVerified: makerStateEvidenceMatches(
          raw.event.evidence,
          expectedProgramId,
          raw.event.maker,
          '0',
        ),
      };
    case 'MakerMinNonceAdvanced':
      if (BigInt(raw.event.newMinNonce) <= BigInt(raw.event.previousMinNonce)) {
        throw new ProgramEventDecodeError('MakerMinNonceAdvanced did not increase the nonce');
      }
      return {
        ...common,
        kind: 'maker_min_nonce_advanced_v1',
        maker: raw.event.maker,
        previousMinNonce: raw.event.previousMinNonce,
        minNonce: raw.event.newMinNonce,
        makerStateVerified: makerStateEvidenceMatches(
          raw.event.evidence,
          expectedProgramId,
          raw.event.maker,
          raw.event.newMinNonce,
        ),
      };
    case 'AllowlistEntryUpdated':
      return {
        ...common,
        kind: 'allowlist_updated_v1',
        key: raw.event.key,
        allowlistKind: raw.event.kind === 0 ? 'verified_collection' : 'mint',
        capabilities: raw.event.capabilities,
        active: raw.event.active,
        accountVerified: raw.event.accountVerified,
      };
    case 'ProtocolInitialized':
      return {
        ...common,
        kind: 'protocol_initialized_v1',
        usdcMint: raw.event.usdcMint,
        maxGiveNfts: raw.event.maxGiveNfts,
        feeBps: raw.event.feeBps,
        configAccountVerified: raw.event.configAccountVerified,
      };
    case 'ProtocolPauseChanged':
      return {
        ...common,
        kind: 'protocol_pause_changed_v1',
        paused: raw.event.paused,
        configAccountVerified: raw.event.configAccountVerified,
      };
  }
}
