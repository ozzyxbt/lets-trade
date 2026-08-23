import { z } from 'zod';

import { isSolanaPublicKey } from '../adapters/base58';
import { BridgeRequestSchema, BridgeResponseSchema } from '../bridge/messages';
import { ReviewedTransactionCommandSchema } from '../bridge/reviewed-signing';

const MarketplaceSchema = z.enum(['collector_crypt', 'phygitals']);
const StandardHintSchema = z.enum([
  'classic_nft',
  'token_2022_nft',
  'pnft',
  'cnft',
  'core_nft',
  'unknown',
]);
const EvidenceSourceSchema = z.enum([
  'route_mint',
  'structured_mint',
  'hydration_asset',
  'resolver_api',
  'canonical_slug',
]);
const EvidenceSchema = z
  .object({ source: EvidenceSourceSchema, redactedValue: z.string().max(100) })
  .strict();

export const ContentInitMessageSchema = z
  .object({
    type: z.literal('CONTENT_INIT'),
    origin: z.string().url(),
    href: z.string().url(),
  })
  .strict();

export const ContentInitResponseSchema = z
  .object({
    ok: z.literal(true),
    channelId: z.string().regex(/^[0-9a-f]{64}$/),
    expectedOrigin: z.string().url(),
  })
  .strict();

export const PageAssetCandidateMessageSchema = z
  .object({
    type: z.literal('PAGE_ASSET_CANDIDATE'),
    channelId: z.string().regex(/^[0-9a-f]{64}$/),
    routeKey: z.string().min(1).max(2048),
    candidate: z
      .object({
        marketplace: MarketplaceSchema,
        canonicalUrl: z.string().url(),
        mint: z.string().min(32).max(44),
        standardHint: StandardHintSchema,
        confidence: z.literal('high'),
        evidence: z.array(EvidenceSchema).min(1).max(8),
      })
      .strict(),
  })
  .strict();

export const PageAssetUnresolvedMessageSchema = z
  .object({
    type: z.literal('PAGE_ASSET_UNRESOLVED'),
    channelId: z.string().regex(/^[0-9a-f]{64}$/),
    routeKey: z.string().min(1).max(2048),
    reasonCode: z.string().min(1).max(80),
  })
  .strict();

export const RouteSignalSchema = z
  .object({
    protocol: z.literal('desk-route-watcher'),
    version: z.literal(1),
    channelId: z.string().regex(/^[0-9a-f]{64}$/),
    href: z.string().url(),
  })
  .strict();

export const WalletForwardMessageSchema = z
  .object({
    type: z.literal('WALLET_BRIDGE_FORWARD'),
    routeKey: z.string().min(1).max(2048),
    request: BridgeRequestSchema,
  })
  .strict();

export const WalletForwardResponseSchema = z
  .object({
    type: z.literal('WALLET_BRIDGE_RESULT'),
    response: BridgeResponseSchema,
  })
  .strict();

export const WalletCommandSchema = z
  .object({
    type: z.literal('WALLET_COMMAND'),
    method: z.enum([
      'discoverWallets',
      'connect',
      'signMessage',
      'signTransaction',
      'signAllTransactions',
    ]),
    payload: z.unknown(),
    timeoutMs: z.number().int().min(1_000).max(120_000).default(60_000),
  })
  .strict();

export const WalletOwnershipCheckSchema = z
  .object({
    type: z.literal('CHECK_ACTIVE_WALLET_OWNERSHIP'),
    address: z.string().refine(isSolanaPublicKey, 'Expected a 32-byte Solana public key'),
  })
  .strict();

export const RuntimeMessageSchema = z.discriminatedUnion('type', [
  ContentInitMessageSchema,
  PageAssetCandidateMessageSchema,
  PageAssetUnresolvedMessageSchema,
  WalletForwardMessageSchema,
  WalletCommandSchema,
  WalletOwnershipCheckSchema,
  ReviewedTransactionCommandSchema,
  z.object({ type: z.literal('GET_ACTIVE_TAB_CONTEXT') }).strict(),
]);

export type ContentInitResponse = z.infer<typeof ContentInitResponseSchema>;
export type PageAssetCandidateMessage = z.infer<typeof PageAssetCandidateMessageSchema>;
export type RuntimeMessage = z.infer<typeof RuntimeMessageSchema>;
export type WalletForwardMessage = z.infer<typeof WalletForwardMessageSchema>;
