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
export const TRUSTED_SIGNER_RESUME_PATH = '/extension-wallet/v1/resume/' as const;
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
export const TrustedSignerResumeDigestSchema = DigestSchema;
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

const TrustedSignerDocumentIdentityCommonShape = {
  origin: z.string().url().max(256),
  tabId: NonnegativeSafeIntegerSchema,
  documentId: DocumentIdSchema,
  frameId: z.literal(0),
  documentLifecycle: z.literal('active'),
} as const;

export const TrustedSignerLaunchDocumentIdentitySchema = z
  .object({
    ...TrustedSignerDocumentIdentityCommonShape,
    pathname: z.literal(TRUSTED_SIGNER_PATH),
  })
  .strict();

export const TrustedSignerDocumentIdentitySchema = z
  .object({
    ...TrustedSignerDocumentIdentityCommonShape,
    pathname: z.literal(TRUSTED_SIGNER_RESUME_PATH),
  })
  .strict();

export type TrustedSignerLaunchDocumentIdentity = z.infer<
  typeof TrustedSignerLaunchDocumentIdentitySchema
>;
export type TrustedSignerDocumentIdentity = z.infer<typeof TrustedSignerDocumentIdentitySchema>;

type RawTrustedSignerSender = {
  origin?: string;
  url?: string;
  tabId?: number;
  documentId?: string;
  frameId?: number;
  documentLifecycle?: string;
};

function normalizedTrustedSignerDocument(
  raw: RawTrustedSignerSender,
  expected: {
    signerOrigin: string;
    tabId: number;
    documentId?: string;
    pathname: typeof TRUSTED_SIGNER_PATH | typeof TRUSTED_SIGNER_RESUME_PATH;
    exactUrl: string;
    allowDevelopmentLoopback?: boolean;
  },
): TrustedSignerLaunchDocumentIdentity | TrustedSignerDocumentIdentity {
  const signerOrigin = parseTrustedSignerOrigin(
    expected.signerOrigin,
    expected.allowDevelopmentLoopback === undefined
      ? {}
      : { allowDevelopmentLoopback: expected.allowDevelopmentLoopback },
  );
  if (!raw.url) throw new Error('Trusted signer sender URL is unavailable');
  const url = new URL(raw.url);
  if (
    raw.origin !== signerOrigin ||
    raw.url !== expected.exactUrl ||
    url.origin !== signerOrigin ||
    url.pathname !== expected.pathname ||
    url.search !== '' ||
    raw.tabId !== expected.tabId ||
    (expected.documentId !== undefined && raw.documentId !== expected.documentId) ||
    raw.frameId !== 0 ||
    raw.documentLifecycle !== 'active' ||
    !raw.documentId
  ) {
    throw new Error('External message did not come from the expected trusted signer document');
  }
  const identity = {
    origin: signerOrigin,
    pathname: expected.pathname,
    tabId: raw.tabId,
    documentId: raw.documentId,
    frameId: raw.frameId,
    documentLifecycle: raw.documentLifecycle,
  };
  return expected.pathname === TRUSTED_SIGNER_PATH
    ? TrustedSignerLaunchDocumentIdentitySchema.parse(identity)
    : TrustedSignerDocumentIdentitySchema.parse(identity);
}

export function normalizeTrustedSignerLaunchSender(
  raw: RawTrustedSignerSender,
  expected: {
    signerOrigin: string;
    tabId: number;
    extensionId: string;
    capability: string;
    documentId?: string;
    allowDevelopmentLoopback?: boolean;
  },
): TrustedSignerLaunchDocumentIdentity {
  return TrustedSignerLaunchDocumentIdentitySchema.parse(
    normalizedTrustedSignerDocument(raw, {
      signerOrigin: expected.signerOrigin,
      tabId: expected.tabId,
      ...(expected.documentId === undefined ? {} : { documentId: expected.documentId }),
      pathname: TRUSTED_SIGNER_PATH,
      exactUrl: trustedSignerLaunchUrl(expected),
      ...(expected.allowDevelopmentLoopback === undefined
        ? {}
        : { allowDevelopmentLoopback: expected.allowDevelopmentLoopback }),
    }),
  );
}

export function normalizeTrustedSignerSender(
  raw: RawTrustedSignerSender,
  expected: {
    signerOrigin: string;
    tabId: number;
    extensionId: string;
    resumeDigestHex: string;
    documentId?: string;
    allowDevelopmentLoopback?: boolean;
  },
): TrustedSignerDocumentIdentity {
  return TrustedSignerDocumentIdentitySchema.parse(
    normalizedTrustedSignerDocument(raw, {
      signerOrigin: expected.signerOrigin,
      tabId: expected.tabId,
      ...(expected.documentId === undefined ? {} : { documentId: expected.documentId }),
      pathname: TRUSTED_SIGNER_RESUME_PATH,
      exactUrl: trustedSignerResumeUrl(expected),
      ...(expected.allowDevelopmentLoopback === undefined
        ? {}
        : { allowDevelopmentLoopback: expected.allowDevelopmentLoopback }),
    }),
  );
}

const ExternalBaseShape = {
  protocol: z.literal(TRUSTED_SIGNER_PROTOCOL),
  version: z.literal(TRUSTED_SIGNER_PROTOCOL_VERSION),
} as const;

const ExternalCommonShape = {
  ...ExternalBaseShape,
  capability: SecretTokenSchema,
} as const;

export const TrustedSignerSecretHelloSchema = z
  .object({
    ...ExternalCommonShape,
    type: z.literal('TRUSTED_SIGNER_SECRET_HELLO'),
  })
  .strict();

export const TrustedSignerResumeSchema = z
  .object({
    ...ExternalBaseShape,
    type: z.literal('TRUSTED_SIGNER_RESUME'),
    resumeDigestHex: TrustedSignerResumeDigestSchema,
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
    expectedRevision: z.literal(2),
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
  TrustedSignerSecretHelloSchema,
  TrustedSignerResumeSchema,
  TrustedSignerPromptStartedSchema,
  TrustedSignerCompleteSchema,
  TrustedSignerCancelSchema,
]);

export type TrustedSignerExternalMessage = z.infer<typeof TrustedSignerExternalMessageSchema>;

export const TrustedSignerFragmentRedeemedResponseSchema = z
  .object({
    ...ExternalCommonShape,
    type: z.literal('TRUSTED_SIGNER_FRAGMENT_REDEEMED'),
    ok: z.literal(true),
    resumeDigestHex: TrustedSignerResumeDigestSchema,
    revision: NonnegativeSafeIntegerSchema,
  })
  .strict();

export type TrustedSignerFragmentRedeemedResponse = z.infer<
  typeof TrustedSignerFragmentRedeemedResponseSchema
>;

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
    revision: z.literal(2),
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

export const TrustedSignerPromptAuthorizationReceiptSchema = z
  .object({
    promptStartedAtMs: NonnegativeSafeIntegerSchema,
    authorizedAtMs: NonnegativeSafeIntegerSchema,
    providerExpiresAtMs: PositiveSafeIntegerSchema,
  })
  .strict()
  .superRefine((receipt, context) => {
    if (receipt.promptStartedAtMs > receipt.authorizedAtMs) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorizedAtMs'],
        message: 'Prompt authorization cannot predate the durable prompt start',
      });
    }
    if (receipt.authorizedAtMs >= receipt.providerExpiresAtMs) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['providerExpiresAtMs'],
        message: 'Prompt authorization must precede provider expiry',
      });
    }
  });

export type TrustedSignerPromptAuthorizationReceipt = z.infer<
  typeof TrustedSignerPromptAuthorizationReceiptSchema
>;

export const TrustedSignerPromptStartedAckSchema = z
  .object({
    ...ExternalTransitionAckCommonShape,
    type: z.literal('TRUSTED_SIGNER_PROMPT_STARTED_ACK'),
    revision: z.literal(3),
    receipt: TrustedSignerPromptAuthorizationReceiptSchema,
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
    TrustedSignerFragmentRedeemedResponseSchema,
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

/** SHA-256 of the canonical 43-character base64url capability UTF-8 bytes. */
export async function trustedSignerResumeDigest(capability: string): Promise<string> {
  const canonical = TrustedSignerCapabilitySchema.parse(capability);
  return bytesToHex(await sha256(new TextEncoder().encode(canonical)));
}

export function trustedSignerResumeUrl(input: {
  signerOrigin: string;
  extensionId: string;
  resumeDigestHex: string;
  allowDevelopmentLoopback?: boolean;
}): string {
  const origin = parseTrustedSignerOrigin(
    input.signerOrigin,
    input.allowDevelopmentLoopback === undefined
      ? {}
      : { allowDevelopmentLoopback: input.allowDevelopmentLoopback },
  );
  const extensionId = TrustedSignerExtensionIdSchema.parse(input.extensionId);
  const resumeDigestHex = TrustedSignerResumeDigestSchema.parse(input.resumeDigestHex);
  const fragment = new URLSearchParams({ extension: extensionId, resume: resumeDigestHex });
  return `${origin}${TRUSTED_SIGNER_RESUME_PATH}#${fragment.toString()}`;
}

export type TrustedSignerLaunchFragment = Readonly<{
  extensionId: string;
  capability: string;
}>;

const MAX_TRUSTED_SIGNER_LAUNCH_FRAGMENT_LENGTH = 256;

/**
 * Parses only the canonical one-time bootstrap fragment emitted by
 * trustedSignerLaunchUrl. The import-free launch document captures it
 * synchronously, redeems it once, and then destroys that document with a full
 * navigation to the separate resume path.
 */
export function parseTrustedSignerLaunchFragment(rawHash: string): TrustedSignerLaunchFragment {
  if (!rawHash.startsWith('#') || rawHash.length > MAX_TRUSTED_SIGNER_LAUNCH_FRAGMENT_LENGTH) {
    throw new Error('Trusted signer launch fragment is invalid');
  }
  const fragment = new URLSearchParams(rawHash.slice(1));
  const extensionId = TrustedSignerExtensionIdSchema.parse(fragment.get('extension'));
  const capability = SecretTokenSchema.parse(fragment.get('capability'));
  const canonical = new URLSearchParams({ extension: extensionId, capability });
  if (rawHash !== `#${canonical.toString()}`) {
    throw new Error('Trusted signer launch fragment is not canonical');
  }
  return { extensionId, capability };
}

export type TrustedSignerResumeFragment = Readonly<{
  extensionId: string;
  resumeDigestHex: string;
}>;

export function parseTrustedSignerResumeFragment(rawHash: string): TrustedSignerResumeFragment {
  if (!rawHash.startsWith('#') || rawHash.length > MAX_TRUSTED_SIGNER_LAUNCH_FRAGMENT_LENGTH) {
    throw new Error('Trusted signer resume fragment is invalid');
  }
  const fragment = new URLSearchParams(rawHash.slice(1));
  const extensionId = TrustedSignerExtensionIdSchema.parse(fragment.get('extension'));
  const resumeDigestHex = TrustedSignerResumeDigestSchema.parse(fragment.get('resume'));
  const canonical = new URLSearchParams({ extension: extensionId, resume: resumeDigestHex });
  if (rawHash !== `#${canonical.toString()}`) {
    throw new Error('Trusted signer resume fragment is not canonical');
  }
  return { extensionId, resumeDigestHex };
}
