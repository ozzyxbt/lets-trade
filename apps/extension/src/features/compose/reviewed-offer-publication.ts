import {
  CreateOfferRequestSchema,
  type CreateOfferRequest,
  type CreateOfferResponse,
} from '@desk/api-client';
import { base64ToBytes, bytesToHex, decodeCanonicalOffer, hashCanonicalOffer } from '@desk/domain';
import { z } from 'zod';

import {
  ReviewedOfferSigningCommandSchema,
  type ReviewedOfferSigningCommand,
} from '../../bridge/reviewed-message-signing';
import { publishOffer } from '../../lib/api';

const OfferHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const ReviewedOfferSigningResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      result: z
        .object({
          address: z.string(),
          offerHash: OfferHashSchema,
          makerSignatureBase58: z.string().min(64).max(88),
          authorization: z.literal('reviewed-trusted-origin'),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: z
        .object({
          code: z.string(),
          message: z.string(),
          userCancelled: z.boolean(),
          retryable: z.boolean(),
        })
        .strict(),
    })
    .strict(),
]);

export type OfferPublicationWalletBinding = Readonly<{
  tabId: number;
  origin: string;
  routeKey: string;
  targetMint: string;
  address: string;
  chain: 'solana:localnet' | 'solana:devnet';
}>;

export type ReviewedOfferPublication = Readonly<{
  command: ReviewedOfferSigningCommand;
  request: CreateOfferRequest;
  response: CreateOfferResponse;
}>;

/**
 * Stable UUID-format idempotency key derived from the already signed offer
 * hash. Retrying after a side-panel/service-worker restart therefore cannot
 * create a second publication identity or silently change the request.
 */
export function offerPublicationIdempotencyKey(offerHash: string): string {
  const normalized = OfferHashSchema.parse(offerHash);
  const bytes = Uint8Array.from(normalized.match(/.{2}/g)!.slice(0, 16), (value) =>
    Number.parseInt(value, 16),
  );
  // The API deliberately accepts only UUID-v4-shaped idempotency keys. This is
  // a deterministic v4 *encoding* (not a claim that the source bytes are
  // random): the input is already the collision-resistant SHA-256 offer ID.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function buildReviewedOfferSigningCommand(input: {
  wallet: OfferPublicationWalletBinding;
  programId: string;
  expectedClusterGenesisHash: string;
  canonicalOfferBase64: string;
  createPrepWorkflowId: string;
  altWorkflowId: string;
  lookupTable: { address: string; addresses: readonly string[] };
  timeoutMs?: number;
}): ReviewedOfferSigningCommand {
  return ReviewedOfferSigningCommandSchema.parse({
    type: 'SIGN_REVIEWED_OFFER',
    ...input.wallet,
    programId: input.programId,
    expectedClusterGenesisHash: input.expectedClusterGenesisHash,
    canonicalOfferBase64: input.canonicalOfferBase64,
    createPrepWorkflowId: input.createPrepWorkflowId,
    altWorkflowId: input.altWorkflowId,
    lookupTable: {
      address: input.lookupTable.address,
      addresses: [...input.lookupTable.addresses],
    },
    timeoutMs: input.timeoutMs ?? 60_000,
  });
}

export function buildCreateOfferRequest(input: {
  canonicalOfferBase64: string;
  offerHash: string;
  makerSignatureBase58: string;
  sourceAccounts: {
    giveNfts: readonly { mint: string; tokenAccount: string }[];
    usdcTokenAccount?: string;
  };
  lookupTable: { address: string; addresses: readonly string[] };
  presentation?: {
    note?: string;
    marketplace?: 'collector_crypt' | 'phygitals';
    pageUrl?: string;
  };
}): CreateOfferRequest {
  return CreateOfferRequestSchema.parse({
    canonicalBytesBase64: input.canonicalOfferBase64,
    makerSignatureBase58: input.makerSignatureBase58,
    sourceAccounts: {
      giveNfts: input.sourceAccounts.giveNfts.map((source) => ({ ...source })),
      ...(input.sourceAccounts.usdcTokenAccount === undefined
        ? {}
        : { usdcTokenAccount: input.sourceAccounts.usdcTokenAccount }),
    },
    lookupTable: {
      address: input.lookupTable.address,
      addresses: [...input.lookupTable.addresses],
    },
    ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
    idempotencyKey: offerPublicationIdempotencyKey(input.offerHash),
  });
}

/**
 * Explicit sign-then-publish adapter. Both activation gates are checked before
 * the first runtime/API side effect; background re-validates every prerequisite
 * and the API independently re-validates the exact signed offer and frozen ALT.
 */
export async function signAndPublishReviewedOffer(input: {
  economicActionsEnabled: boolean;
  trustedTransportAvailable: boolean;
  command: ReviewedOfferSigningCommand;
  sourceAccounts: {
    giveNfts: readonly { mint: string; tokenAccount: string }[];
    usdcTokenAccount?: string;
  };
  lookupTable: { address: string; addresses: readonly string[] };
  presentation?: {
    note?: string;
    marketplace?: 'collector_crypt' | 'phygitals';
    pageUrl?: string;
  };
  sendRuntimeMessage?: (message: ReviewedOfferSigningCommand) => Promise<unknown>;
  publish?: (request: CreateOfferRequest) => Promise<CreateOfferResponse>;
}): Promise<ReviewedOfferPublication> {
  if (!input.economicActionsEnabled || !input.trustedTransportAvailable) {
    throw new Error('Trusted Desk wallet transport is required before offer publication.');
  }
  const command = ReviewedOfferSigningCommandSchema.parse(input.command);
  if (
    input.lookupTable.address !== command.lookupTable.address ||
    JSON.stringify(input.lookupTable.addresses) !== JSON.stringify(command.lookupTable.addresses)
  ) {
    throw new Error('Publication lookup table differs from the reviewed signer command.');
  }
  const raw = await (input.sendRuntimeMessage ?? chrome.runtime.sendMessage)(command);
  const signing = ReviewedOfferSigningResponseSchema.parse(raw);
  if (!signing.ok) throw new Error(`${signing.error.code}: ${signing.error.message}`);
  const expectedOfferHash = await reviewedOfferHash(command);
  if (
    signing.result.address !== command.address ||
    signing.result.offerHash !== expectedOfferHash
  ) {
    throw new Error('Trusted signer response differs from the reviewed offer or maker.');
  }
  const request = buildCreateOfferRequest({
    canonicalOfferBase64: command.canonicalOfferBase64,
    offerHash: signing.result.offerHash,
    makerSignatureBase58: signing.result.makerSignatureBase58,
    sourceAccounts: input.sourceAccounts,
    lookupTable: input.lookupTable,
    ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
  });
  const response = await (input.publish ?? publishOffer)(request);
  if (response.offerHash !== signing.result.offerHash) {
    throw new Error('Desk API publication response differs from the signed offer hash.');
  }
  return { command, request, response };
}

async function reviewedOfferHash(command: ReviewedOfferSigningCommand): Promise<string> {
  // Never trust an offer hash supplied only by the signer response.
  return bytesToHex(
    await hashCanonicalOffer(decodeCanonicalOffer(base64ToBytes(command.canonicalOfferBase64))),
  );
}
