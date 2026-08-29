import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  sha256,
  SolanaAddressSchema,
} from '@desk/domain';
import { z } from 'zod';

export const TRUSTED_SIGNER_PROTOCOL = 'desk-trusted-wallet' as const;
export const TRUSTED_SIGNER_PROTOCOL_VERSION = 1 as const;
export const TRUSTED_SIGNER_PATH = '/extension-wallet/v1/' as const;
export const MAX_TRUSTED_SIGNER_REQUEST_TTL_MS = 120_000 as const;
export const MAX_TRUSTED_SIGNER_RECOVERY_TTL_MS = 24 * 60 * 60 * 1_000;

const MARKETPLACE_ORIGINS = new Set([
  'https://collectorcrypt.com',
  'https://www.collectorcrypt.com',
  'https://phygitals.com',
  'https://www.phygitals.com',
]);

const Base64Schema = z
  .string()
  .min(4)
  .max(24_000)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)
  .refine((value) => {
    try {
      return bytesToBase64(base64ToBytes(value)) === value;
    } catch {
      return false;
    }
  }, 'Expected canonical RFC 4648 base64');
const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const TrustedSignerCapabilitySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const SecretTokenSchema = TrustedSignerCapabilitySchema;
export const TrustedSignerExtensionIdSchema = z.string().regex(/^[a-p]{32}$/);
const DocumentIdSchema = z.string().min(1).max(256);
const NonnegativeSafeIntegerSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const PositiveSafeIntegerSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

function exactOriginSchema(options: { allowDevelopmentLoopback: boolean }): z.ZodType<string> {
  return z
    .string()
    .url()
    .max(256)
    .refine((value) => {
      const url = new URL(value);
      if (
        url.origin !== value ||
        url.username !== '' ||
        url.password !== '' ||
        url.hostname.includes('*') ||
        url.pathname !== '/' ||
        url.search !== '' ||
        url.hash !== ''
      ) {
        return false;
      }
      if (url.protocol === 'https:') return true;
      return (
        options.allowDevelopmentLoopback &&
        url.protocol === 'http:' &&
        url.hostname === '127.0.0.1' &&
        url.port !== ''
      );
    }, 'Expected an exact HTTPS origin or an explicitly enabled 127.0.0.1 development origin')
    .refine((value) => !MARKETPLACE_ORIGINS.has(value), 'Marketplace origins cannot be signers');
}

export function parseTrustedSignerOrigin(
  raw: string,
  options: { allowDevelopmentLoopback?: boolean } = {},
): string {
  return exactOriginSchema({
    allowDevelopmentLoopback: options.allowDevelopmentLoopback === true,
  }).parse(raw);
}

const MarketplaceOriginSchema = z
  .string()
  .url()
  .max(256)
  .refine((value) => new URL(value).origin === value, 'Expected an exact marketplace origin')
  .refine((value) => MARKETPLACE_ORIGINS.has(value), 'Expected an allowlisted marketplace origin');

export const TrustedSignerContextSchema = z
  .object({
    extensionId: TrustedSignerExtensionIdSchema,
    signerOrigin: z.string().url().max(256),
    signerPath: z.literal(TRUSTED_SIGNER_PATH),
    marketplaceOrigin: MarketplaceOriginSchema,
    marketplaceRouteKey: z.string().url().max(2_048),
    marketplaceDocumentId: DocumentIdSchema,
    targetMint: SolanaAddressSchema,
    chain: z.enum(['solana:localnet', 'solana:devnet']),
  })
  .strict()
  .superRefine((value, context) => {
    if (new URL(value.marketplaceRouteKey).origin !== value.marketplaceOrigin) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['marketplaceRouteKey'],
        message: 'Marketplace route differs from its bound origin',
      });
    }
    try {
      parseTrustedSignerOrigin(value.signerOrigin, { allowDevelopmentLoopback: true });
    } catch {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['signerOrigin'],
        message: 'Signer origin is not an eligible exact origin',
      });
    }
    if (value.signerOrigin === value.marketplaceOrigin) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['signerOrigin'],
        message: 'Signer and marketplace origins must be separate',
      });
    }
  });

export type TrustedSignerContext = z.infer<typeof TrustedSignerContextSchema>;

const CommonRequestShape = {
  protocol: z.literal(TRUSTED_SIGNER_PROTOCOL),
  version: z.literal(TRUSTED_SIGNER_PROTOCOL_VERSION),
  requestId: z.string().uuid(),
  capability: SecretTokenSchema,
  issuedAtMs: NonnegativeSafeIntegerSchema,
  expiresAtMs: PositiveSafeIntegerSchema,
  recoveryExpiresAtMs: PositiveSafeIntegerSchema,
  context: TrustedSignerContextSchema,
} as const;

const ConnectRequestBodySchema = z
  .object({
    ...CommonRequestShape,
    operation: z.literal('connect'),
    expectedAddress: z.null(),
    reviewAction: z.literal('wallet_discovery'),
  })
  .strict();

const SignMessageRequestBodySchema = z
  .object({
    ...CommonRequestShape,
    operation: z.literal('signMessage'),
    expectedAddress: SolanaAddressSchema,
    reviewAction: z.enum(['wallet_confirmation', 'offer', 'api_intent']),
    messageBase64: Base64Schema,
    payloadDigestHex: DigestSchema,
  })
  .strict();

const SignTransactionRequestBodySchema = z
  .object({
    ...CommonRequestShape,
    operation: z.literal('signTransaction'),
    expectedAddress: SolanaAddressSchema,
    reviewAction: z.enum(['alt_lifecycle', 'create_prep', 'cancel', 'atomic_fill']),
    transactionBase64: Base64Schema,
    transactionKind: z.enum(['legacy', 'versioned']),
    payloadDigestHex: DigestSchema,
  })
  .strict();

export const TrustedSignerRequestBodySchema = z
  .discriminatedUnion('operation', [
    ConnectRequestBodySchema,
    SignMessageRequestBodySchema,
    SignTransactionRequestBodySchema,
  ])
  .superRefine((value, context) => {
    if (
      value.recoveryExpiresAtMs < value.expiresAtMs ||
      value.recoveryExpiresAtMs - value.issuedAtMs > MAX_TRUSTED_SIGNER_RECOVERY_TTL_MS
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['recoveryExpiresAtMs'],
        message: 'Recovery must cover the request without exceeding the 24-hour privacy cap',
      });
    }
    if (value.operation === 'connect' && value.recoveryExpiresAtMs !== value.expiresAtMs) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['recoveryExpiresAtMs'],
        message: 'Non-authorizing discovery has no post-request result recovery window',
      });
    }
  });

export type TrustedSignerRequestBody = z.infer<typeof TrustedSignerRequestBodySchema>;

export const TrustedSignerRequestSchema = z
  .object({
    body: TrustedSignerRequestBodySchema,
    requestDigestHex: DigestSchema,
  })
  .strict();

export type TrustedSignerRequest = z.infer<typeof TrustedSignerRequestSchema>;

function requestDigestPreimage(body: TrustedSignerRequestBody): Uint8Array {
  return new TextEncoder().encode(
    `Desk trusted wallet request\nVersion: 1\n${JSON.stringify(body)}`,
  );
}

function requestPayload(body: TrustedSignerRequestBody): Uint8Array | null {
  switch (body.operation) {
    case 'connect':
      return null;
    case 'signMessage':
      return base64ToBytes(body.messageBase64);
    case 'signTransaction':
      return base64ToBytes(body.transactionBase64);
  }
}

export async function createTrustedSignerRequest(
  rawBody: TrustedSignerRequestBody,
): Promise<TrustedSignerRequest> {
  const body = TrustedSignerRequestBodySchema.parse(rawBody);
  const payload = requestPayload(body);
  if (body.operation !== 'connect' && payload !== null) {
    const actualPayloadDigest = bytesToHex(await sha256(payload));
    if (actualPayloadDigest !== body.payloadDigestHex) {
      throw new Error('Trusted signer payload digest differs from its exact bytes');
    }
  }
  return {
    body,
    requestDigestHex: bytesToHex(await sha256(requestDigestPreimage(body))),
  };
}

export async function validateTrustedSignerRequest(
  raw: unknown,
  expected: {
    nowMs: number;
    signerOrigin: string;
    extensionId: string;
    allowDevelopmentLoopback?: boolean;
  },
): Promise<TrustedSignerRequest> {
  if (!Number.isSafeInteger(expected.nowMs) || expected.nowMs < 0) {
    throw new Error('Trusted signer validation time must be a nonnegative safe integer');
  }
  const request = TrustedSignerRequestSchema.parse(raw);
  const expectedOrigin = parseTrustedSignerOrigin(
    expected.signerOrigin,
    expected.allowDevelopmentLoopback === undefined
      ? {}
      : { allowDevelopmentLoopback: expected.allowDevelopmentLoopback },
  );
  if (
    request.body.context.signerOrigin !== expectedOrigin ||
    request.body.context.extensionId !== TrustedSignerExtensionIdSchema.parse(expected.extensionId)
  ) {
    throw new Error('Trusted signer request targets a different origin or extension');
  }
  if (
    request.body.issuedAtMs > expected.nowMs ||
    expected.nowMs >= request.body.expiresAtMs ||
    request.body.expiresAtMs <= request.body.issuedAtMs ||
    request.body.expiresAtMs - request.body.issuedAtMs > MAX_TRUSTED_SIGNER_REQUEST_TTL_MS
  ) {
    throw new Error('Trusted signer request is outside its short-lived validity window');
  }
  const canonical = await createTrustedSignerRequest(request.body);
  if (canonical.requestDigestHex !== request.requestDigestHex) {
    throw new Error('Trusted signer request digest differs from its complete command');
  }
  return canonical;
}

/**
 * Validates a hostile persisted request without reapplying the short request
 * TTL. Phase transitions and completed-result recovery enforce their own
 * inclusive expiry boundaries after this canonical integrity check.
 */
export async function validatePersistedTrustedSignerRequest(
  raw: unknown,
  expected: {
    signerOrigin: string;
    extensionId: string;
    allowDevelopmentLoopback?: boolean;
  },
): Promise<TrustedSignerRequest> {
  const request = TrustedSignerRequestSchema.parse(raw);
  const signerOrigin = parseTrustedSignerOrigin(
    expected.signerOrigin,
    expected.allowDevelopmentLoopback === undefined
      ? {}
      : { allowDevelopmentLoopback: expected.allowDevelopmentLoopback },
  );
  if (
    request.body.context.signerOrigin !== signerOrigin ||
    request.body.context.extensionId !== TrustedSignerExtensionIdSchema.parse(expected.extensionId)
  ) {
    throw new Error('Persisted trusted signer request has a different configured binding');
  }
  const canonical = await createTrustedSignerRequest(request.body);
  if (canonical.requestDigestHex !== request.requestDigestHex) {
    throw new Error('Persisted trusted signer request digest differs from its complete command');
  }
  return canonical;
}

export const TrustedSignerDocumentIdentitySchema = z
  .object({
    origin: z.string().url().max(256),
    pathname: z.literal(TRUSTED_SIGNER_PATH),
    tabId: NonnegativeSafeIntegerSchema,
    documentId: DocumentIdSchema,
    frameId: z.literal(0),
    documentLifecycle: z.literal('active'),
  })
  .strict();

export type TrustedSignerDocumentIdentity = z.infer<typeof TrustedSignerDocumentIdentitySchema>;

export function normalizeTrustedSignerSender(
  raw: {
    origin?: string;
    url?: string;
    tabId?: number;
    documentId?: string;
    frameId?: number;
    documentLifecycle?: string;
  },
  expected: {
    signerOrigin: string;
    tabId: number;
    extensionId: string;
    capability: string;
    documentId?: string;
    allowDevelopmentLoopback?: boolean;
  },
): TrustedSignerDocumentIdentity {
  const signerOrigin = parseTrustedSignerOrigin(
    expected.signerOrigin,
    expected.allowDevelopmentLoopback === undefined
      ? {}
      : { allowDevelopmentLoopback: expected.allowDevelopmentLoopback },
  );
  if (!raw.url) throw new Error('Trusted signer sender URL is unavailable');
  const url = new URL(raw.url);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const fragmentEntries = [...fragment.entries()];
  const extensionId = TrustedSignerExtensionIdSchema.parse(expected.extensionId);
  const capability = SecretTokenSchema.parse(expected.capability);
  if (
    raw.origin !== signerOrigin ||
    url.origin !== signerOrigin ||
    url.pathname !== TRUSTED_SIGNER_PATH ||
    url.search !== '' ||
    fragmentEntries.length !== 2 ||
    fragment.get('extension') !== extensionId ||
    fragment.get('capability') !== capability ||
    raw.tabId !== expected.tabId ||
    (expected.documentId !== undefined && raw.documentId !== expected.documentId) ||
    raw.frameId !== 0 ||
    raw.documentLifecycle !== 'active' ||
    !raw.documentId
  ) {
    throw new Error('External message did not come from the expected trusted signer document');
  }
  return TrustedSignerDocumentIdentitySchema.parse({
    origin: signerOrigin,
    pathname: url.pathname,
    tabId: raw.tabId,
    documentId: raw.documentId,
    frameId: raw.frameId,
    documentLifecycle: raw.documentLifecycle,
  });
}

const ExternalCommonShape = {
  protocol: z.literal(TRUSTED_SIGNER_PROTOCOL),
  version: z.literal(TRUSTED_SIGNER_PROTOCOL_VERSION),
  capability: SecretTokenSchema,
} as const;

export const TrustedSignerHelloSchema = z
  .object({
    ...ExternalCommonShape,
    type: z.literal('TRUSTED_SIGNER_HELLO'),
  })
  .strict();

const ClaimedExternalCommonShape = {
  ...ExternalCommonShape,
  requestId: z.string().uuid(),
  requestDigestHex: DigestSchema,
  claimId: SecretTokenSchema,
} as const;

export const TrustedSignerPromptStartedSchema = z
  .object({
    ...ClaimedExternalCommonShape,
    type: z.literal('TRUSTED_SIGNER_PROMPT_STARTED'),
  })
  .strict();

const ConnectResultSchema = z
  .object({ operation: z.literal('connect'), address: SolanaAddressSchema })
  .strict();
const SignMessageResultSchema = z
  .object({
    operation: z.literal('signMessage'),
    address: SolanaAddressSchema,
    signedMessageBase64: Base64Schema,
    signatureBase64: Base64Schema.refine(
      (value) => base64ToBytes(value).length === 64,
      'Expected a 64-byte Ed25519 signature',
    ),
  })
  .strict();
const SignTransactionResultSchema = z
  .object({
    operation: z.literal('signTransaction'),
    address: SolanaAddressSchema,
    signedTransactionBase64: Base64Schema,
  })
  .strict();

export const TrustedSignerResultSchema = z.discriminatedUnion('operation', [
  ConnectResultSchema,
  SignMessageResultSchema,
  SignTransactionResultSchema,
]);

export type TrustedSignerResult = z.infer<typeof TrustedSignerResultSchema>;

export const TrustedSignerCompleteSchema = z
  .object({
    ...ClaimedExternalCommonShape,
    type: z.literal('TRUSTED_SIGNER_COMPLETE'),
    result: TrustedSignerResultSchema,
  })
  .strict();

export const TrustedSignerCancelSchema = z
  .object({
    ...ClaimedExternalCommonShape,
    type: z.literal('TRUSTED_SIGNER_CANCEL'),
    reason: z.enum(['USER_REJECTED', 'WALLET_UNAVAILABLE', 'WALLET_ERROR']),
  })
  .strict();

export const TrustedSignerExternalMessageSchema = z.discriminatedUnion('type', [
  TrustedSignerHelloSchema,
  TrustedSignerPromptStartedSchema,
  TrustedSignerCompleteSchema,
  TrustedSignerCancelSchema,
]);

export type TrustedSignerExternalMessage = z.infer<typeof TrustedSignerExternalMessageSchema>;

const ExternalSuccessCommonShape = {
  ...ExternalCommonShape,
  ok: z.literal(true),
  claimId: SecretTokenSchema,
  revision: NonnegativeSafeIntegerSchema,
} as const;

const ExternalClaimedCommonShape = {
  ...ExternalSuccessCommonShape,
  request: TrustedSignerRequestSchema,
} as const;

const TrustedSignerClaimedResponseObjectSchema = z
  .object({
    ...ExternalClaimedCommonShape,
    type: z.literal('TRUSTED_SIGNER_CLAIMED'),
  })
  .strict();

export const TrustedSignerClaimedResponseSchema =
  TrustedSignerClaimedResponseObjectSchema.superRefine((value, context) => {
    if (value.capability !== value.request.body.capability) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['capability'],
        message: 'Claimed response capability differs from its exact request',
      });
    }
  });

export type TrustedSignerClaimedResponse = z.infer<typeof TrustedSignerClaimedResponseSchema>;

const ExternalTransitionAckCommonShape = {
  ...ExternalSuccessCommonShape,
  requestId: z.string().uuid(),
  requestDigestHex: DigestSchema,
} as const;

export const TrustedSignerPromptStartedAckSchema = z
  .object({
    ...ExternalTransitionAckCommonShape,
    type: z.literal('TRUSTED_SIGNER_PROMPT_STARTED_ACK'),
  })
  .strict();

export type TrustedSignerPromptStartedAck = z.infer<typeof TrustedSignerPromptStartedAckSchema>;

export const TrustedSignerCompleteAckSchema = z
  .object({
    ...ExternalTransitionAckCommonShape,
    type: z.literal('TRUSTED_SIGNER_COMPLETE_ACK'),
  })
  .strict();

export type TrustedSignerCompleteAck = z.infer<typeof TrustedSignerCompleteAckSchema>;

export const TrustedSignerCancelAckSchema = z
  .object({
    ...ExternalTransitionAckCommonShape,
    type: z.literal('TRUSTED_SIGNER_CANCEL_ACK'),
  })
  .strict();

export type TrustedSignerCancelAck = z.infer<typeof TrustedSignerCancelAckSchema>;

export const TrustedSignerExternalErrorCodeSchema = z.enum([
  'INVALID_MESSAGE',
  'UNTRUSTED_SENDER',
  'CAPABILITY_UNAVAILABLE',
  'TRANSITION_REJECTED',
  'PERSISTENCE_FAILED',
  'INTERNAL_ERROR',
]);

export type TrustedSignerExternalErrorCode = z.infer<typeof TrustedSignerExternalErrorCodeSchema>;

export const TrustedSignerErrorResponseSchema = z
  .object({
    protocol: z.literal(TRUSTED_SIGNER_PROTOCOL),
    version: z.literal(TRUSTED_SIGNER_PROTOCOL_VERSION),
    type: z.literal('TRUSTED_SIGNER_ERROR'),
    ok: z.literal(false),
    code: TrustedSignerExternalErrorCodeSchema,
  })
  .strict();

export type TrustedSignerErrorResponse = z.infer<typeof TrustedSignerErrorResponseSchema>;

export const TrustedSignerExternalResponseSchema = z
  .discriminatedUnion('type', [
    TrustedSignerClaimedResponseObjectSchema,
    TrustedSignerPromptStartedAckSchema,
    TrustedSignerCompleteAckSchema,
    TrustedSignerCancelAckSchema,
    TrustedSignerErrorResponseSchema,
  ])
  .superRefine((value, context) => {
    if (
      value.type === 'TRUSTED_SIGNER_CLAIMED' &&
      value.capability !== value.request.body.capability
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['capability'],
        message: 'Claimed response capability differs from its exact request',
      });
    }
  });

export type TrustedSignerExternalResponse = z.infer<typeof TrustedSignerExternalResponseSchema>;

export function createSecretToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return bytesToBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

export function trustedSignerLaunchUrl(input: {
  signerOrigin: string;
  extensionId: string;
  capability: string;
  allowDevelopmentLoopback?: boolean;
}): string {
  const origin = parseTrustedSignerOrigin(
    input.signerOrigin,
    input.allowDevelopmentLoopback === undefined
      ? {}
      : { allowDevelopmentLoopback: input.allowDevelopmentLoopback },
  );
  const extensionId = TrustedSignerExtensionIdSchema.parse(input.extensionId);
  const capability = SecretTokenSchema.parse(input.capability);
  const fragment = new URLSearchParams({ extension: extensionId, capability });
  return `${origin}${TRUSTED_SIGNER_PATH}#${fragment.toString()}`;
}
