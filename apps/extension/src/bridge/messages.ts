import { z } from 'zod';

import { isSolanaPublicKey } from '../adapters/base58';

const ChannelIdSchema = z.string().regex(/^[0-9a-f]{64}$/);
const RequestIdSchema = z.string().uuid();
const Base64Schema = z
  .string()
  .min(4)
  .max(16_384)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/)
  .refine((value) => value.length % 4 === 0, 'Expected canonical padded base64');
const AddressSchema = z.string().refine(isSolanaPublicKey, 'Expected a 32-byte Solana public key');

export const BridgeMethodSchema = z.enum([
  'discoverWallets',
  'connect',
  'signMessage',
  'signTransaction',
  'signAllTransactions',
]);

export const BridgeRequestSchema = z
  .object({
    protocol: z.literal('desk-wallet-bridge'),
    version: z.literal(1),
    channelId: ChannelIdSchema,
    requestId: RequestIdSchema,
    method: BridgeMethodSchema,
    payload: z.unknown(),
    expiresAtMs: z.number().int().positive(),
  })
  .strict();

export const DiscoverWalletsPayloadSchema = z.object({}).strict();
export const ConnectPayloadSchema = z.object({ walletId: z.string().min(1).max(128) }).strict();
export const SignMessagePayloadSchema = z
  .object({
    walletId: z.string().min(1).max(128),
    address: AddressSchema,
    messageBase64: Base64Schema,
  })
  .strict();
export const SignTransactionPayloadSchema = z
  .object({
    walletId: z.string().min(1).max(128),
    address: AddressSchema,
    transactionBase64: Base64Schema,
    transactionKind: z.enum(['legacy', 'versioned']),
    chain: z.enum(['solana:devnet', 'solana:localnet']),
  })
  .strict();
export const SignAllTransactionsPayloadSchema = z
  .object({
    walletId: z.string().min(1).max(128),
    address: AddressSchema,
    transactions: z
      .array(
        z
          .object({
            transactionBase64: Base64Schema,
            transactionKind: z.enum(['legacy', 'versioned']),
          })
          .strict(),
      )
      .min(1)
      .max(8),
    chain: z.enum(['solana:devnet', 'solana:localnet']),
  })
  .strict();

export const BridgeResponseSchema = z.discriminatedUnion('ok', [
  z
    .object({
      protocol: z.literal('desk-wallet-bridge'),
      version: z.literal(1),
      channelId: ChannelIdSchema,
      requestId: RequestIdSchema,
      method: BridgeMethodSchema,
      ok: z.literal(true),
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      protocol: z.literal('desk-wallet-bridge'),
      version: z.literal(1),
      channelId: ChannelIdSchema,
      requestId: RequestIdSchema,
      method: BridgeMethodSchema,
      ok: z.literal(false),
      error: z
        .object({
          code: z.string().min(1).max(80),
          message: z.string().min(1).max(300),
          userCancelled: z.boolean(),
        })
        .strict(),
    })
    .strict(),
]);

export type BridgeMethod = z.infer<typeof BridgeMethodSchema>;
export type BridgeRequest = z.infer<typeof BridgeRequestSchema>;
export type BridgeResponse = z.infer<typeof BridgeResponseSchema>;

const WalletSummarySchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(128),
    kind: z.enum(['wallet_standard', 'legacy_injected']),
    icon: z.string().max(16_384).optional(),
    accounts: z.array(AddressSchema).max(32),
    features: z.array(z.string().min(1).max(128)).max(32),
  })
  .strict();

export const DiscoverWalletsResultSchema = z
  .object({ wallets: z.array(WalletSummarySchema).max(32) })
  .strict();
export const ConnectResultSchema = z
  .object({ walletId: z.string().min(1).max(128), accounts: z.array(AddressSchema).min(1).max(32) })
  .strict();
export const SignMessageResultSchema = z
  .object({
    address: AddressSchema,
    signatureBase64: Base64Schema.refine(
      (value) => atob(value).length === 64,
      'Expected a 64-byte Ed25519 signature',
    ),
  })
  .strict();
export const SignTransactionResultSchema = z
  .object({ address: AddressSchema, signedTransactionBase64: Base64Schema })
  .strict();
export const SignAllTransactionsResultSchema = z
  .object({
    address: AddressSchema,
    signedTransactionsBase64: z.array(Base64Schema).min(1).max(8),
  })
  .strict();

export function parseBridgeResult(method: BridgeMethod, result: unknown): unknown {
  switch (method) {
    case 'discoverWallets':
      return DiscoverWalletsResultSchema.parse(result);
    case 'connect':
      return ConnectResultSchema.parse(result);
    case 'signMessage':
      return SignMessageResultSchema.parse(result);
    case 'signTransaction':
      return SignTransactionResultSchema.parse(result);
    case 'signAllTransactions':
      return SignAllTransactionsResultSchema.parse(result);
  }
}

export function parseMethodPayload(request: BridgeRequest): unknown {
  switch (request.method) {
    case 'discoverWallets':
      return DiscoverWalletsPayloadSchema.parse(request.payload);
    case 'connect':
      return ConnectPayloadSchema.parse(request.payload);
    case 'signMessage':
      return SignMessagePayloadSchema.parse(request.payload);
    case 'signTransaction':
      return SignTransactionPayloadSchema.parse(request.payload);
    case 'signAllTransactions':
      return SignAllTransactionsPayloadSchema.parse(request.payload);
  }
}

export type BridgeEventCheck =
  | { accepted: true; response: BridgeResponse }
  | {
      accepted: false;
      reason: 'WRONG_SOURCE' | 'WRONG_ORIGIN' | 'INVALID_MESSAGE' | 'WRONG_CHANNEL';
    };

export function validateBridgeResponseEvent(input: {
  sourceIsWindow: boolean;
  eventOrigin: string;
  expectedOrigin: string;
  channelId: string;
  expectedMethod?: BridgeMethod;
  data: unknown;
}): BridgeEventCheck {
  if (!input.sourceIsWindow) return { accepted: false, reason: 'WRONG_SOURCE' };
  if (input.eventOrigin !== input.expectedOrigin) {
    return { accepted: false, reason: 'WRONG_ORIGIN' };
  }
  const parsed = BridgeResponseSchema.safeParse(input.data);
  if (!parsed.success) return { accepted: false, reason: 'INVALID_MESSAGE' };
  if (parsed.data.channelId !== input.channelId) {
    return { accepted: false, reason: 'WRONG_CHANNEL' };
  }
  if (input.expectedMethod !== undefined && parsed.data.method !== input.expectedMethod) {
    return { accepted: false, reason: 'INVALID_MESSAGE' };
  }
  if (parsed.data.ok) {
    try {
      parseBridgeResult(parsed.data.method, parsed.data.result);
    } catch {
      return { accepted: false, reason: 'INVALID_MESSAGE' };
    }
  }
  return { accepted: true, response: parsed.data };
}
