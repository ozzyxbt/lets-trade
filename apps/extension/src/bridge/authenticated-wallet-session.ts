import { bytesToBase64, bytesToHex, sha256, SolanaAddressSchema } from '@desk/domain';
import {
  MAX_TRUSTED_SIGNER_REQUEST_TTL_MS,
  TRUSTED_SIGNER_PATH,
  TrustedSignerCapabilitySchema,
  TrustedSignerContextSchema,
  TrustedSignerDocumentIdentitySchema,
  validateTrustedSignerRequest,
  type TrustedSignerDocumentIdentity,
  type TrustedSignerRequest,
} from '@desk/wallet-transport';
import { z } from 'zod';

import {
  sameWalletContextBinding,
  verifyWalletConfirmationProof,
  walletConfirmationChallengeFromTranscript,
  WalletContextBindingSchema,
  WalletConfirmationTranscriptSchema,
  type WalletConfirmationTranscript,
  type WalletContextBinding,
} from './wallet-session';
import {
  AuthenticatedDocumentBindingSchema,
  sameAuthenticatedDocument,
  type AuthenticatedDocumentBinding,
} from './authenticated-document';

const NonnegativeSafeIntegerSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const DocumentIdSchema = z.string().min(1).max(256);
const PersistenceEntriesSchema = z.array(
  z.object({ key: z.string(), value: z.unknown() }).strict(),
);

export const AuthenticatedWalletSessionIdSchema = z.string().uuid();

export const AuthenticatedWalletSessionRevocationReasonSchema = z.enum([
  'USER_REVOKED',
  'PAGE_CHANGED',
  'ACCOUNT_CHANGED',
  'CHAIN_CHANGED',
  'DISCONNECTED',
]);

export type AuthenticatedWalletSessionRevocationReason = z.infer<
  typeof AuthenticatedWalletSessionRevocationReasonSchema
>;

const PendingRecordSchema = z
  .object({
    version: z.literal(1),
    revision: z.literal(0),
    phase: z.literal('pending'),
    transcript: WalletConfirmationTranscriptSchema,
    challengeDigestHex: DigestSchema,
  })
  .strict();

const WalletSessionProofSchema = z
  .object({
    address: z.string().min(1).max(64),
    signedMessageBase64: z.string().min(4).max(16_384),
    signatureBase64: z.string().min(4).max(128),
  })
  .strict();

const ActiveRecordSchema = z
  .object({
    version: z.literal(1),
    revision: z.literal(1),
    phase: z.literal('active'),
    transcript: WalletConfirmationTranscriptSchema,
    challengeDigestHex: DigestSchema,
    activatedAtMs: NonnegativeSafeIntegerSchema,
    proof: WalletSessionProofSchema,
  })
  .strict()
  .superRefine((record, context) => {
    if (
      record.activatedAtMs < record.transcript.issuedAtMs ||
      record.activatedAtMs >= record.transcript.expiresAtMs
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['activatedAtMs'],
        message: 'Wallet session activation must occur inside the challenge lifetime',
      });
    }
    if (record.proof.address !== record.transcript.expectedAddress) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['proof', 'address'],
        message: 'Wallet session proof address differs from its transcript',
      });
    }
  });

const ProviderPromptUseClaimSchema = z
  .object({
    requestId: z.string().uuid(),
    requestDigestHex: DigestSchema,
    operation: z.enum(['signMessage', 'signTransaction']),
    reviewAction: z.enum([
      'offer',
      'api_intent',
      'alt_lifecycle',
      'create_prep',
      'cancel',
      'atomic_fill',
    ]),
    payloadDigestHex: DigestSchema,
    prelaunchVerifiedAtMs: NonnegativeSafeIntegerSchema,
    requestIssuedAtMs: NonnegativeSafeIntegerSchema,
    requestExpiresAtMs: NonnegativeSafeIntegerSchema,
    requestContext: TrustedSignerContextSchema,
    capabilityDigestHex: DigestSchema,
    claimIdDigestHex: DigestSchema,
    signerDocument: TrustedSignerDocumentIdentitySchema,
    claimedAtMs: NonnegativeSafeIntegerSchema,
    claimDigestHex: DigestSchema,
  })
  .strict()
  .superRefine((claim, context) => {
    const actionMatchesOperation =
      (claim.operation === 'signMessage' &&
        (claim.reviewAction === 'offer' || claim.reviewAction === 'api_intent')) ||
      (claim.operation === 'signTransaction' &&
        (claim.reviewAction === 'alt_lifecycle' ||
          claim.reviewAction === 'create_prep' ||
          claim.reviewAction === 'cancel' ||
          claim.reviewAction === 'atomic_fill'));
    if (!actionMatchesOperation) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reviewAction'],
        message: 'Wallet session use review action differs from its operation',
      });
    }
    if (
      claim.requestExpiresAtMs <= claim.requestIssuedAtMs ||
      claim.requestExpiresAtMs - claim.requestIssuedAtMs > MAX_TRUSTED_SIGNER_REQUEST_TTL_MS
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['requestExpiresAtMs'],
        message: 'Wallet session use request has an invalid short-lived validity window',
      });
    }
  });

const UseClaimedRecordSchema = z
  .object({
    version: z.literal(1),
    revision: z.literal(2),
    phase: z.literal('use_claimed'),
    previousRevision: z.literal(1),
    previousPhase: z.literal('active'),
    transcript: WalletConfirmationTranscriptSchema,
    challengeDigestHex: DigestSchema,
    activatedAtMs: NonnegativeSafeIntegerSchema,
    proof: WalletSessionProofSchema,
    useClaim: ProviderPromptUseClaimSchema,
  })
  .strict()
  .superRefine((record, context) => {
    const { transcript, useClaim } = record;
    if (
      record.activatedAtMs < transcript.issuedAtMs ||
      record.activatedAtMs >= transcript.expiresAtMs ||
      useClaim.prelaunchVerifiedAtMs < record.activatedAtMs ||
      useClaim.requestIssuedAtMs < useClaim.prelaunchVerifiedAtMs ||
      useClaim.requestIssuedAtMs < record.activatedAtMs ||
      useClaim.requestExpiresAtMs > transcript.sessionExpiresAtMs ||
      useClaim.claimedAtMs < useClaim.requestIssuedAtMs ||
      useClaim.claimedAtMs >= useClaim.requestExpiresAtMs ||
      useClaim.claimedAtMs >= transcript.sessionExpiresAtMs
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['useClaim', 'claimedAtMs'],
        message: 'Wallet session use claim history is impossible',
      });
    }
    if (record.proof.address !== transcript.expectedAddress) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['proof', 'address'],
        message: 'Wallet session proof address differs from its transcript',
      });
    }
    if (
      useClaim.requestContext.extensionId !== transcript.extensionId ||
      useClaim.requestContext.signerOrigin !== transcript.signerOrigin ||
      useClaim.requestContext.signerPath !== TRUSTED_SIGNER_PATH ||
      useClaim.requestContext.marketplaceOrigin !== transcript.binding.origin ||
      useClaim.requestContext.marketplaceRouteKey !== transcript.binding.routeKey ||
      useClaim.requestContext.marketplaceDocumentId !==
        transcript.authenticatedDocument.documentId ||
      useClaim.requestContext.targetMint !== transcript.binding.targetMint ||
      useClaim.requestContext.chain !== transcript.binding.chain ||
      useClaim.signerDocument.origin !== transcript.signerOrigin ||
      useClaim.signerDocument.tabId === transcript.binding.tabId ||
      useClaim.signerDocument.documentId === transcript.authenticatedDocument.documentId ||
      useClaim.signerDocument.documentId === transcript.sidePanelDocumentId
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['useClaim', 'requestContext'],
        message: 'Wallet session use claim differs from its authenticated document context',
      });
    }
  });

const RevokedRecordSchema = z
  .object({
    version: z.literal(1),
    revision: z.union([z.literal(1), z.literal(2)]),
    phase: z.literal('revoked'),
    previousRevision: z.union([z.literal(0), z.literal(1)]),
    previousPhase: z.enum(['pending', 'active']),
    transcript: WalletConfirmationTranscriptSchema,
    challengeDigestHex: DigestSchema,
    activatedAtMs: NonnegativeSafeIntegerSchema.nullable(),
    revokedAtMs: NonnegativeSafeIntegerSchema,
    reason: AuthenticatedWalletSessionRevocationReasonSchema,
  })
  .strict()
  .superRefine((record, context) => {
    const pendingHistory =
      record.previousPhase === 'pending' &&
      record.previousRevision === 0 &&
      record.revision === 1 &&
      record.activatedAtMs === null &&
      record.revokedAtMs < record.transcript.expiresAtMs;
    const activeHistory =
      record.previousPhase === 'active' &&
      record.previousRevision === 1 &&
      record.revision === 2 &&
      record.activatedAtMs !== null &&
      record.activatedAtMs >= record.transcript.issuedAtMs &&
      record.activatedAtMs < record.transcript.expiresAtMs &&
      record.activatedAtMs <= record.revokedAtMs;
    if (!pendingHistory && !activeHistory) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['revision'],
        message: 'Wallet session revocation history is impossible',
      });
    }
    if (
      record.revokedAtMs < record.transcript.issuedAtMs ||
      record.revokedAtMs >= record.transcript.sessionExpiresAtMs
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['revokedAtMs'],
        message: 'Wallet session revocation is outside the session lifetime',
      });
    }
  });

const SupersededRecordSchema = z
  .object({
    version: z.literal(1),
    revision: z.union([z.literal(1), z.literal(2)]),
    phase: z.literal('superseded'),
    previousRevision: z.union([z.literal(0), z.literal(1)]),
    previousPhase: z.enum(['pending', 'active']),
    transcript: WalletConfirmationTranscriptSchema,
    challengeDigestHex: DigestSchema,
    activatedAtMs: NonnegativeSafeIntegerSchema.nullable(),
    supersededAtMs: NonnegativeSafeIntegerSchema,
    supersededByConfirmationId: AuthenticatedWalletSessionIdSchema,
  })
  .strict()
  .superRefine((record, context) => {
    const pendingHistory =
      record.previousPhase === 'pending' &&
      record.previousRevision === 0 &&
      record.revision === 1 &&
      record.activatedAtMs === null &&
      record.supersededAtMs < record.transcript.expiresAtMs;
    const activeHistory =
      record.previousPhase === 'active' &&
      record.previousRevision === 1 &&
      record.revision === 2 &&
      record.activatedAtMs !== null &&
      record.activatedAtMs >= record.transcript.issuedAtMs &&
      record.activatedAtMs < record.transcript.expiresAtMs &&
      record.activatedAtMs <= record.supersededAtMs;
    if (!pendingHistory && !activeHistory) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['revision'],
        message: 'Wallet session supersession history is impossible',
      });
    }
    if (
      record.supersededAtMs < record.transcript.issuedAtMs ||
      record.supersededAtMs >= record.transcript.sessionExpiresAtMs
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['supersededAtMs'],
        message: 'Wallet session supersession is outside the session lifetime',
      });
    }
    if (record.supersededByConfirmationId === record.transcript.confirmationId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['supersededByConfirmationId'],
        message: 'Wallet session cannot supersede itself',
      });
    }
  });

export const AuthenticatedWalletSessionRecordSchema = z.union([
  PendingRecordSchema,
  ActiveRecordSchema,
  UseClaimedRecordSchema,
  RevokedRecordSchema,
  SupersededRecordSchema,
]);

export type AuthenticatedWalletSessionRecord = z.infer<
  typeof AuthenticatedWalletSessionRecordSchema
>;
export type PendingAuthenticatedWalletSessionRecord = Extract<
  AuthenticatedWalletSessionRecord,
  { phase: 'pending' }
>;
export type ActiveAuthenticatedWalletSessionRecord = Extract<
  AuthenticatedWalletSessionRecord,
  { phase: 'active' }
>;
export type UseClaimedAuthenticatedWalletSessionRecord = Extract<
  AuthenticatedWalletSessionRecord,
  { phase: 'use_claimed' }
>;

export type AuthenticatedWalletSessionProviderUseAuthorization = Readonly<{
  /** Exact durable record written before the provider-time authorization returns. */
  record: UseClaimedAuthenticatedWalletSessionRecord;
  /** Fresh clock observed immediately after that durable write completed. */
  persistedAtMs: number;
}>;

export interface AuthenticatedWalletSessionPersistence {
  read(confirmationId: string): Promise<unknown | null>;
  write(confirmationId: string, record: AuthenticatedWalletSessionRecord): Promise<void>;
  remove(confirmationId: string): Promise<void>;
  list(): Promise<readonly { key: string; value: unknown }[]>;
}

export type AuthenticatedWalletSessionPrelaunchSnapshot = Readonly<{
  confirmationId: string;
  revision: number;
  address: string;
  sidePanelDocumentId: string;
  binding: Readonly<WalletContextBinding>;
  authenticatedDocument: Readonly<AuthenticatedDocumentBinding>;
  /** Clock floor captured by the successful persisted-session prelaunch check. */
  prelaunchVerifiedAtMs: number;
  sessionExpiresAtMs: number;
}>;

export class AuthenticatedWalletSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthenticatedWalletSessionError';
  }
}

class AuthenticatedWalletSessionClockError extends AuthenticatedWalletSessionError {
  constructor(message: string) {
    super(message);
    this.name = 'AuthenticatedWalletSessionClockError';
  }
}

export type AuthenticatedWalletSessionConfig = Readonly<{
  extensionId: string;
  signerOrigin: string;
}>;

export type AuthenticatedWalletSessionCoordinatorOptions = Readonly<{
  createConfirmationId?: () => string;
  createNonceBase64?: () => string;
  now?: () => number;
}>;

export type IssueAuthenticatedWalletSessionInput = Readonly<{
  expectedAddress: string;
  binding: WalletContextBinding;
  authenticatedDocument: AuthenticatedDocumentBinding;
  sidePanelDocumentId: string;
  issuedAtMs: number;
  expiresAtMs: number;
  sessionExpiresAtMs: number;
}>;

export type ActivateAuthenticatedWalletSessionInput = Readonly<{
  confirmationId: string;
  sidePanelDocumentId: string;
  result: Readonly<{
    address: string;
    signedMessageBase64: string;
    signatureBase64: string;
  }>;
  nowMs: number;
}>;

export type RequireActiveWalletSessionPrelaunchInput = Readonly<{
  expectedAddress: string;
  binding: WalletContextBinding;
  authenticatedDocument: AuthenticatedDocumentBinding;
  sidePanelDocumentId: string;
  nowMs: number;
}>;

export type ClaimProviderPromptUseInput = Readonly<{
  confirmationId: string;
  expectedAddress: string;
  binding: WalletContextBinding;
  authenticatedDocument: AuthenticatedDocumentBinding;
  sidePanelDocumentId: string;
  prelaunchVerifiedAtMs: number;
  request: TrustedSignerRequest;
  claimId: string;
  signerDocument: TrustedSignerDocumentIdentity;
  nowMs: number;
}>;

export type RevokeAuthenticatedWalletSessionInput = Readonly<{
  confirmationId: string;
  reason: AuthenticatedWalletSessionRevocationReason;
  nowMs: number;
}>;

let AUTHORITY_QUEUE: Promise<void> = Promise.resolve();

async function serialized<T>(task: () => Promise<T>): Promise<T> {
  const previous = AUTHORITY_QUEUE;
  let release = (): void => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => current);
  AUTHORITY_QUEUE = tail;
  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (AUTHORITY_QUEUE === tail) AUTHORITY_QUEUE = Promise.resolve();
  }
}

function parseNow(nowMs: number): number {
  const parsed = NonnegativeSafeIntegerSchema.safeParse(nowMs);
  if (!parsed.success) {
    throw new AuthenticatedWalletSessionError('Wallet session clock is invalid');
  }
  return parsed.data;
}

type ProviderPromptUseClaim = z.infer<typeof ProviderPromptUseClaimSchema>;
type ProviderPromptUseClaimWithoutDigest = Omit<ProviderPromptUseClaim, 'claimDigestHex'>;

async function challengeDigestHex(transcript: WalletConfirmationTranscript): Promise<string> {
  const challenge = walletConfirmationChallengeFromTranscript(transcript);
  return bytesToHex(await sha256(challenge.message));
}

async function secretDigestHex(secret: string): Promise<string> {
  return bytesToHex(await sha256(new TextEncoder().encode(secret)));
}

async function providerPromptUseClaimDigestHex(input: {
  confirmationId: string;
  challengeDigestHex: string;
  activatedAtMs: number;
  useClaim: ProviderPromptUseClaimWithoutDigest;
}): Promise<string> {
  const { useClaim } = input;
  const canonical = JSON.stringify({
    protocol: 'desk-wallet-session-provider-use',
    version: 1,
    confirmationId: input.confirmationId,
    sessionRevision: 2,
    previousRevision: 1,
    previousPhase: 'active',
    challengeDigestHex: input.challengeDigestHex,
    activatedAtMs: input.activatedAtMs,
    requestId: useClaim.requestId,
    requestDigestHex: useClaim.requestDigestHex,
    operation: useClaim.operation,
    reviewAction: useClaim.reviewAction,
    payloadDigestHex: useClaim.payloadDigestHex,
    prelaunchVerifiedAtMs: useClaim.prelaunchVerifiedAtMs,
    requestIssuedAtMs: useClaim.requestIssuedAtMs,
    requestExpiresAtMs: useClaim.requestExpiresAtMs,
    requestContext: {
      extensionId: useClaim.requestContext.extensionId,
      signerOrigin: useClaim.requestContext.signerOrigin,
      signerPath: useClaim.requestContext.signerPath,
      marketplaceOrigin: useClaim.requestContext.marketplaceOrigin,
      marketplaceRouteKey: useClaim.requestContext.marketplaceRouteKey,
      marketplaceDocumentId: useClaim.requestContext.marketplaceDocumentId,
      targetMint: useClaim.requestContext.targetMint,
      chain: useClaim.requestContext.chain,
    },
    capabilityDigestHex: useClaim.capabilityDigestHex,
    claimIdDigestHex: useClaim.claimIdDigestHex,
    signerDocument: {
      origin: useClaim.signerDocument.origin,
      pathname: useClaim.signerDocument.pathname,
      tabId: useClaim.signerDocument.tabId,
      documentId: useClaim.signerDocument.documentId,
      frameId: useClaim.signerDocument.frameId,
      documentLifecycle: useClaim.signerDocument.documentLifecycle,
    },
    claimedAtMs: useClaim.claimedAtMs,
  });
  return bytesToHex(
    await sha256(
      new TextEncoder().encode(`Desk authenticated wallet provider use claim\n${canonical}`),
    ),
  );
}

function recordExpiry(record: AuthenticatedWalletSessionRecord): number {
  return record.phase === 'pending'
    ? record.transcript.expiresAtMs
    : record.transcript.sessionExpiresAtMs;
}

type ScopeOccupyingAuthenticatedWalletSessionRecord =
  | PendingAuthenticatedWalletSessionRecord
  | ActiveAuthenticatedWalletSessionRecord
  | UseClaimedAuthenticatedWalletSessionRecord;

function isScopeOccupyingRecord(
  record: AuthenticatedWalletSessionRecord,
): record is ScopeOccupyingAuthenticatedWalletSessionRecord {
  return record.phase === 'pending' || record.phase === 'active' || record.phase === 'use_claimed';
}

function sameMarketplaceDocumentScope(
  left: WalletConfirmationTranscript,
  right: WalletConfirmationTranscript,
): boolean {
  return (
    left.extensionId === right.extensionId &&
    left.signerOrigin === right.signerOrigin &&
    left.binding.tabId === right.binding.tabId &&
    sameAuthenticatedDocument(left.authenticatedDocument, right.authenticatedDocument)
  );
}

function revokedRecord(
  record: PendingAuthenticatedWalletSessionRecord | ActiveAuthenticatedWalletSessionRecord,
  reason: AuthenticatedWalletSessionRevocationReason,
  revokedAtMs: number,
): AuthenticatedWalletSessionRecord {
  return AuthenticatedWalletSessionRecordSchema.parse({
    version: 1,
    revision: record.revision + 1,
    phase: 'revoked',
    previousRevision: record.revision,
    previousPhase: record.phase,
    transcript: record.transcript,
    challengeDigestHex: record.challengeDigestHex,
    activatedAtMs: record.phase === 'active' ? record.activatedAtMs : null,
    revokedAtMs,
    reason,
  });
}

function supersededRecord(
  record: PendingAuthenticatedWalletSessionRecord | ActiveAuthenticatedWalletSessionRecord,
  supersededByConfirmationId: string,
  supersededAtMs: number,
): AuthenticatedWalletSessionRecord {
  return AuthenticatedWalletSessionRecordSchema.parse({
    version: 1,
    revision: record.revision + 1,
    phase: 'superseded',
    previousRevision: record.revision,
    previousPhase: record.phase,
    transcript: record.transcript,
    challengeDigestHex: record.challengeDigestHex,
    activatedAtMs: record.phase === 'active' ? record.activatedAtMs : null,
    supersededAtMs,
    supersededByConfirmationId,
  });
}

export async function validateAuthenticatedWalletSessionRecord(
  raw: unknown,
  input: AuthenticatedWalletSessionConfig & { nowMs: number },
): Promise<AuthenticatedWalletSessionRecord> {
  const nowMs = parseNow(input.nowMs);
  const record = AuthenticatedWalletSessionRecordSchema.parse(raw);
  if (
    record.transcript.extensionId !== input.extensionId ||
    record.transcript.signerOrigin !== input.signerOrigin
  ) {
    throw new AuthenticatedWalletSessionError(
      'Wallet session belongs to a different extension or signer origin',
    );
  }
  if (nowMs < record.transcript.issuedAtMs) {
    throw new AuthenticatedWalletSessionClockError('Wallet session was issued in the future');
  }
  const digest = await challengeDigestHex(record.transcript);
  if (digest !== record.challengeDigestHex) {
    throw new AuthenticatedWalletSessionError('Wallet session challenge digest changed');
  }
  if (record.phase === 'active' || record.phase === 'use_claimed') {
    if (nowMs < record.activatedAtMs) {
      throw new AuthenticatedWalletSessionClockError('Wallet session activation is in the future');
    }
    const challenge = walletConfirmationChallengeFromTranscript(record.transcript);
    await verifyWalletConfirmationProof({
      expectedAddress: record.transcript.expectedAddress,
      challenge,
      result: record.proof,
      nowMs: record.activatedAtMs,
    });
  }
  if (record.phase === 'use_claimed') {
    if (nowMs < record.useClaim.claimedAtMs) {
      throw new AuthenticatedWalletSessionClockError('Wallet session use claim is in the future');
    }
    const { claimDigestHex, ...useClaimWithoutDigest } = record.useClaim;
    const digest = await providerPromptUseClaimDigestHex({
      confirmationId: record.transcript.confirmationId,
      challengeDigestHex: record.challengeDigestHex,
      activatedAtMs: record.activatedAtMs,
      useClaim: useClaimWithoutDigest,
    });
    if (digest !== claimDigestHex) {
      throw new AuthenticatedWalletSessionError('Wallet session provider use claim digest changed');
    }
    // This record intentionally keeps no capability secret or complete request.
    // A future provider-time authorizer must also match the requestId and
    // requestDigestHex correlation, secret digests, and exact signer document
    // against the live trusted-signer capability record.
  }
  if (record.phase === 'revoked' && nowMs < record.revokedAtMs) {
    throw new AuthenticatedWalletSessionClockError('Wallet session revocation is in the future');
  }
  if (record.phase === 'superseded' && nowMs < record.supersededAtMs) {
    throw new AuthenticatedWalletSessionClockError('Wallet session supersession is in the future');
  }
  return record;
}

/**
 * Dormant, provider-free state for a proof-of-control wallet session.
 *
 * This coordinator intentionally exposes no provider invocation. A provider
 * prompt use can be claimed exactly once and is persisted before return, but a
 * future provider-time integration must still cross-check the corresponding
 * trusted-signer capability record before treating that claim as authority.
 * `requireActivePrelaunch` remains a non-authorizing snapshot only.
 */
export class AuthenticatedWalletSessionCoordinator {
  readonly #persistence: AuthenticatedWalletSessionPersistence;
  readonly #config: AuthenticatedWalletSessionConfig;
  readonly #createConfirmationId: () => string;
  readonly #createNonceBase64: () => string;
  readonly #now: () => number;

  constructor(
    persistence: AuthenticatedWalletSessionPersistence,
    config: AuthenticatedWalletSessionConfig,
    options: AuthenticatedWalletSessionCoordinatorOptions = {},
  ) {
    this.#persistence = persistence;
    this.#config = config;
    this.#createConfirmationId = options.createConfirmationId ?? (() => crypto.randomUUID());
    this.#createNonceBase64 =
      options.createNonceBase64 ??
      (() => {
        const bytes = crypto.getRandomValues(new Uint8Array(32));
        return bytesToBase64(bytes);
      });
    this.#now = options.now ?? (() => Date.now());
  }

  async #currentRecords(nowMs: number): Promise<{
    records: AuthenticatedWalletSessionRecord[];
    occupiedConfirmationIds: Set<string>;
  }> {
    const parsedEntries = PersistenceEntriesSchema.safeParse(await this.#persistence.list());
    if (!parsedEntries.success) {
      throw new AuthenticatedWalletSessionError('Wallet session storage listing is malformed');
    }
    const entries = parsedEntries.data;
    const records: AuthenticatedWalletSessionRecord[] = [];
    const occupiedConfirmationIds = new Set<string>();
    let removedInvalid = false;
    for (const entry of entries) {
      try {
        const confirmationId = AuthenticatedWalletSessionIdSchema.parse(entry.key);
        const structurallyValidRecord = AuthenticatedWalletSessionRecordSchema.parse(entry.value);
        if (structurallyValidRecord.transcript.confirmationId !== confirmationId) {
          throw new AuthenticatedWalletSessionError(
            'Wallet session storage key differs from its transcript',
          );
        }
        if (
          structurallyValidRecord.transcript.extensionId !== this.#config.extensionId ||
          structurallyValidRecord.transcript.signerOrigin !== this.#config.signerOrigin
        ) {
          // The physical storage namespace is shared by all configured signer
          // authorities. A strict, key-matching foreign record is retained for
          // its owner to validate/purge, but still reserves its UUID so issue()
          // can never overwrite it.
          occupiedConfirmationIds.add(confirmationId);
          continue;
        }
        const record = await validateAuthenticatedWalletSessionRecord(structurallyValidRecord, {
          ...this.#config,
          nowMs,
        });
        if (nowMs >= recordExpiry(record)) {
          await this.#persistence.remove(entry.key);
          continue;
        }
        occupiedConfirmationIds.add(confirmationId);
        records.push(record);
      } catch (error) {
        if (error instanceof AuthenticatedWalletSessionClockError) throw error;
        await this.#persistence.remove(entry.key);
        removedInvalid = true;
      }
    }
    if (removedInvalid) {
      throw new AuthenticatedWalletSessionError(
        'Wallet session storage contained malformed proof state and was purged',
      );
    }
    return { records, occupiedConfirmationIds };
  }

  async issue(
    input: IssueAuthenticatedWalletSessionInput,
  ): Promise<PendingAuthenticatedWalletSessionRecord> {
    return serialized(async () => {
      const nowMs = parseNow(input.issuedAtMs);
      const { records, occupiedConfirmationIds } = await this.#currentRecords(nowMs);
      const confirmationId = AuthenticatedWalletSessionIdSchema.parse(this.#createConfirmationId());
      if (occupiedConfirmationIds.has(confirmationId)) {
        throw new AuthenticatedWalletSessionError('Wallet session identifier already exists');
      }
      const challenge = walletConfirmationChallengeFromTranscript({
        protocol: 'desk-wallet-session',
        version: 1,
        action: 'authenticate',
        extensionId: this.#config.extensionId,
        signerOrigin: this.#config.signerOrigin,
        confirmationId,
        expectedAddress: input.expectedAddress,
        sidePanelDocumentId: input.sidePanelDocumentId,
        binding: input.binding,
        authenticatedDocument: input.authenticatedDocument,
        issuedAtMs: input.issuedAtMs,
        expiresAtMs: input.expiresAtMs,
        sessionExpiresAtMs: input.sessionExpiresAtMs,
        nonceBase64: this.#createNonceBase64(),
      });
      const sameScope = records
        .filter(isScopeOccupyingRecord)
        .filter((record) => sameMarketplaceDocumentScope(record.transcript, challenge.transcript));
      if (sameScope.length > 1) {
        throw new AuthenticatedWalletSessionError(
          'Multiple live wallet sessions exist for one marketplace document',
        );
      }
      const current = sameScope[0];
      if (current !== undefined) {
        if (current.phase === 'use_claimed') {
          throw new AuthenticatedWalletSessionError(
            'A wallet session provider use already occupies this marketplace document',
          );
        }
        await this.#persistence.write(
          current.transcript.confirmationId,
          supersededRecord(current, confirmationId, nowMs),
        );
      }
      const record = PendingRecordSchema.parse({
        version: 1,
        revision: 0,
        phase: 'pending',
        transcript: challenge.transcript,
        challengeDigestHex: await challengeDigestHex(challenge.transcript),
      });
      await this.#persistence.write(confirmationId, record);
      return record;
    });
  }

  async activate(
    input: ActivateAuthenticatedWalletSessionInput,
  ): Promise<ActiveAuthenticatedWalletSessionRecord> {
    return serialized(async () => {
      const nowMs = parseNow(input.nowMs);
      const confirmationId = AuthenticatedWalletSessionIdSchema.parse(input.confirmationId);
      const raw = await this.#persistence.read(confirmationId);
      if (raw === null) {
        throw new AuthenticatedWalletSessionError('Wallet session challenge is unavailable');
      }
      const current = await validateAuthenticatedWalletSessionRecord(raw, {
        ...this.#config,
        nowMs,
      });
      if (current.transcript.confirmationId !== confirmationId || current.phase !== 'pending') {
        throw new AuthenticatedWalletSessionError(
          'Wallet session proof was already consumed or revoked',
        );
      }
      if (current.transcript.sidePanelDocumentId !== input.sidePanelDocumentId) {
        throw new AuthenticatedWalletSessionError(
          'Wallet session confirmation came from a different side-panel document',
        );
      }
      const { records } = await this.#currentRecords(nowMs);
      const liveSameScope = records.filter(
        (record) =>
          isScopeOccupyingRecord(record) &&
          sameMarketplaceDocumentScope(record.transcript, current.transcript),
      );
      if (
        liveSameScope.length !== 1 ||
        liveSameScope[0]?.transcript.confirmationId !== confirmationId
      ) {
        throw new AuthenticatedWalletSessionError(
          'Wallet session challenge is not the unique live document proof state',
        );
      }
      const challenge = walletConfirmationChallengeFromTranscript(current.transcript);
      await verifyWalletConfirmationProof({
        expectedAddress: current.transcript.expectedAddress,
        challenge,
        result: input.result,
        nowMs,
      });
      const next = ActiveRecordSchema.parse({
        version: 1,
        revision: 1,
        phase: 'active',
        transcript: current.transcript,
        challengeDigestHex: current.challengeDigestHex,
        activatedAtMs: nowMs,
        proof: input.result,
      });
      await this.#persistence.write(confirmationId, next);
      return next;
    });
  }

  /**
   * Revalidates persisted proof state for prelaunch checks only. This snapshot
   * MUST NOT authorize a provider call; provider-time use requires a separate
   * serialized request claim that closes the revoke/use race.
   */
  async requireActivePrelaunch(
    input: RequireActiveWalletSessionPrelaunchInput,
  ): Promise<AuthenticatedWalletSessionPrelaunchSnapshot> {
    return serialized(async () => {
      const nowMs = parseNow(input.nowMs);
      const { records } = await this.#currentRecords(nowMs);
      const scoped = records.filter(
        (record) =>
          isScopeOccupyingRecord(record) &&
          record.transcript.binding.tabId === input.binding.tabId &&
          sameAuthenticatedDocument(
            record.transcript.authenticatedDocument,
            input.authenticatedDocument,
          ),
      );
      if (scoped.length !== 1) {
        throw new AuthenticatedWalletSessionError(
          'No unique authenticated wallet session exists for this marketplace document',
        );
      }
      const record = scoped[0];
      if (
        record?.phase !== 'active' ||
        record.transcript.expectedAddress !== input.expectedAddress ||
        record.transcript.sidePanelDocumentId !== input.sidePanelDocumentId ||
        !sameWalletContextBinding(record.transcript.binding, input.binding) ||
        !sameAuthenticatedDocument(
          record.transcript.authenticatedDocument,
          input.authenticatedDocument,
        ) ||
        nowMs >= record.transcript.sessionExpiresAtMs
      ) {
        throw new AuthenticatedWalletSessionError(
          'Authenticated wallet session differs from the exact reviewed page',
        );
      }
      const snapshot = {
        confirmationId: record.transcript.confirmationId,
        revision: record.revision,
        address: record.transcript.expectedAddress,
        sidePanelDocumentId: record.transcript.sidePanelDocumentId,
        binding: Object.freeze({ ...record.transcript.binding }),
        authenticatedDocument: Object.freeze({ ...record.transcript.authenticatedDocument }),
        prelaunchVerifiedAtMs: nowMs,
        sessionExpiresAtMs: record.transcript.sessionExpiresAtMs,
      };
      return Object.freeze(snapshot);
    });
  }

  /**
   * Irreversibly consumes an active proof for one exact economic signer
   * request. Persistence completes before this returns. The returned record is
   * not, by itself, permission to invoke a provider: the provider-time boundary
   * must additionally match its request correlation to the live transport
   * capability record.
   */
  async claimProviderPromptUse(
    input: ClaimProviderPromptUseInput,
  ): Promise<UseClaimedAuthenticatedWalletSessionRecord> {
    return (await this.#claimProviderPromptUse(input)).record;
  }

  /**
   * Provider-bound form of the one-shot transition. In addition to the exact
   * persisted record it carries the post-write clock observation that later
   * browser and transport gates must preserve as their monotonic floor.
   */
  async claimProviderPromptUseForAuthorization(
    input: ClaimProviderPromptUseInput,
  ): Promise<AuthenticatedWalletSessionProviderUseAuthorization> {
    return this.#claimProviderPromptUse(input);
  }

  async #claimProviderPromptUse(
    input: ClaimProviderPromptUseInput,
  ): Promise<AuthenticatedWalletSessionProviderUseAuthorization> {
    return serialized(async () => {
      const nowMs = parseNow(input.nowMs);
      const confirmationId = AuthenticatedWalletSessionIdSchema.parse(input.confirmationId);
      const expectedAddress = SolanaAddressSchema.parse(input.expectedAddress);
      const binding = WalletContextBindingSchema.parse(input.binding);
      const authenticatedDocument = AuthenticatedDocumentBindingSchema.parse(
        input.authenticatedDocument,
      );
      const sidePanelDocumentId = DocumentIdSchema.parse(input.sidePanelDocumentId);
      const prelaunchVerifiedAtMs = parseNow(input.prelaunchVerifiedAtMs);
      const claimId = TrustedSignerCapabilitySchema.parse(input.claimId);
      const signerDocument = TrustedSignerDocumentIdentitySchema.parse(input.signerDocument);
      const request = await validateTrustedSignerRequest(input.request, {
        nowMs,
        signerOrigin: this.#config.signerOrigin,
        extensionId: this.#config.extensionId,
        allowDevelopmentLoopback: true,
      });
      if (request.body.operation === 'connect') {
        throw new AuthenticatedWalletSessionError(
          'Wallet discovery cannot consume an authenticated wallet session',
        );
      }
      const reviewAction = request.body.reviewAction;
      if (reviewAction === 'wallet_confirmation') {
        throw new AuthenticatedWalletSessionError(
          'Wallet confirmation cannot consume or renew its own authenticated session',
        );
      }

      const raw = await this.#persistence.read(confirmationId);
      if (raw === null) {
        throw new AuthenticatedWalletSessionError('Wallet session is unavailable for provider use');
      }
      const current = await validateAuthenticatedWalletSessionRecord(raw, {
        ...this.#config,
        nowMs,
      });
      if (current.transcript.confirmationId !== confirmationId || current.phase !== 'active') {
        throw new AuthenticatedWalletSessionError(
          'Wallet session provider use was already claimed or is unavailable',
        );
      }

      const { records } = await this.#currentRecords(nowMs);
      const scoped = records.filter(
        (record) =>
          isScopeOccupyingRecord(record) &&
          sameMarketplaceDocumentScope(record.transcript, current.transcript),
      );
      if (
        scoped.length !== 1 ||
        scoped[0]?.phase !== 'active' ||
        scoped[0].transcript.confirmationId !== confirmationId
      ) {
        throw new AuthenticatedWalletSessionError(
          'Wallet session is not the unique active proof for this marketplace document',
        );
      }

      const transcript = current.transcript;
      const requestContext = request.body.context;
      if (
        transcript.expectedAddress !== expectedAddress ||
        transcript.sidePanelDocumentId !== sidePanelDocumentId ||
        !sameWalletContextBinding(transcript.binding, binding) ||
        !sameAuthenticatedDocument(transcript.authenticatedDocument, authenticatedDocument) ||
        request.body.expectedAddress !== expectedAddress ||
        prelaunchVerifiedAtMs < current.activatedAtMs ||
        request.body.issuedAtMs < prelaunchVerifiedAtMs ||
        request.body.expiresAtMs > transcript.sessionExpiresAtMs ||
        requestContext.extensionId !== transcript.extensionId ||
        requestContext.signerOrigin !== transcript.signerOrigin ||
        requestContext.signerPath !== TRUSTED_SIGNER_PATH ||
        requestContext.marketplaceOrigin !== transcript.binding.origin ||
        requestContext.marketplaceRouteKey !== transcript.binding.routeKey ||
        requestContext.marketplaceDocumentId !== transcript.authenticatedDocument.documentId ||
        requestContext.targetMint !== transcript.binding.targetMint ||
        requestContext.chain !== transcript.binding.chain ||
        signerDocument.origin !== transcript.signerOrigin ||
        signerDocument.tabId === transcript.binding.tabId ||
        signerDocument.documentId === transcript.authenticatedDocument.documentId ||
        signerDocument.documentId === transcript.sidePanelDocumentId
      ) {
        throw new AuthenticatedWalletSessionError(
          'Provider use request differs from the exact authenticated wallet session',
        );
      }
      if (
        request.body.issuedAtMs < current.activatedAtMs ||
        nowMs < request.body.issuedAtMs ||
        nowMs >= request.body.expiresAtMs ||
        nowMs >= transcript.sessionExpiresAtMs
      ) {
        throw new AuthenticatedWalletSessionError(
          'Provider use request is outside the authenticated session validity window',
        );
      }

      const [capabilityDigestHex, claimIdDigestHex] = await Promise.all([
        secretDigestHex(request.body.capability),
        secretDigestHex(claimId),
      ]);
      const claimedAtMs = parseNow(this.#now());
      if (claimedAtMs < nowMs) {
        throw new AuthenticatedWalletSessionClockError(
          'Wallet session provider use clock moved backwards before persistence',
        );
      }
      if (claimedAtMs >= request.body.expiresAtMs || claimedAtMs >= transcript.sessionExpiresAtMs) {
        throw new AuthenticatedWalletSessionError(
          'Provider use expired before its durable claim could be constructed',
        );
      }
      const useClaimWithoutDigest = {
        requestId: request.body.requestId,
        requestDigestHex: request.requestDigestHex,
        operation: request.body.operation,
        reviewAction,
        payloadDigestHex: request.body.payloadDigestHex,
        prelaunchVerifiedAtMs,
        requestIssuedAtMs: request.body.issuedAtMs,
        requestExpiresAtMs: request.body.expiresAtMs,
        requestContext,
        capabilityDigestHex,
        claimIdDigestHex,
        signerDocument,
        claimedAtMs,
      } satisfies ProviderPromptUseClaimWithoutDigest;
      const claimDigestHex = await providerPromptUseClaimDigestHex({
        confirmationId,
        challengeDigestHex: current.challengeDigestHex,
        activatedAtMs: current.activatedAtMs,
        useClaim: useClaimWithoutDigest,
      });
      const next = UseClaimedRecordSchema.parse({
        version: 1,
        revision: 2,
        phase: 'use_claimed',
        previousRevision: 1,
        previousPhase: 'active',
        transcript,
        challengeDigestHex: current.challengeDigestHex,
        activatedAtMs: current.activatedAtMs,
        proof: current.proof,
        useClaim: { ...useClaimWithoutDigest, claimDigestHex },
      });
      const immediatelyBeforeWriteMs = parseNow(this.#now());
      if (immediatelyBeforeWriteMs < claimedAtMs) {
        throw new AuthenticatedWalletSessionClockError(
          'Wallet session provider use clock moved backwards before persistence',
        );
      }
      if (
        immediatelyBeforeWriteMs >= request.body.expiresAtMs ||
        immediatelyBeforeWriteMs >= transcript.sessionExpiresAtMs
      ) {
        throw new AuthenticatedWalletSessionError(
          'Provider use expired before its durable claim could be persisted',
        );
      }
      await this.#persistence.write(confirmationId, next);
      const immediatelyAfterWriteMs = parseNow(this.#now());
      if (immediatelyAfterWriteMs < immediatelyBeforeWriteMs) {
        throw new AuthenticatedWalletSessionClockError(
          'Wallet session provider use clock moved backwards during persistence',
        );
      }
      if (
        immediatelyAfterWriteMs >= request.body.expiresAtMs ||
        immediatelyAfterWriteMs >= transcript.sessionExpiresAtMs
      ) {
        // The irreversible record deliberately remains burned. Rolling it back
        // after an expired or ambiguous write could authorize a second prompt.
        throw new AuthenticatedWalletSessionError(
          'Provider use expired while its durable claim was being persisted',
        );
      }
      return Object.freeze({ record: next, persistedAtMs: immediatelyAfterWriteMs });
    });
  }

  async revoke(
    input: RevokeAuthenticatedWalletSessionInput,
  ): Promise<AuthenticatedWalletSessionRecord> {
    return serialized(async () => {
      const nowMs = parseNow(input.nowMs);
      const confirmationId = AuthenticatedWalletSessionIdSchema.parse(input.confirmationId);
      const raw = await this.#persistence.read(confirmationId);
      if (raw === null) {
        throw new AuthenticatedWalletSessionError('Wallet session is unavailable');
      }
      const current = await validateAuthenticatedWalletSessionRecord(raw, {
        ...this.#config,
        nowMs,
      });
      if (current.transcript.confirmationId !== confirmationId) {
        throw new AuthenticatedWalletSessionError(
          'Wallet session storage key differs from its transcript',
        );
      }
      if (nowMs >= recordExpiry(current)) {
        await this.#persistence.remove(confirmationId);
        throw new AuthenticatedWalletSessionError('Wallet session expired before revocation');
      }
      if (current.phase === 'use_claimed') {
        throw new AuthenticatedWalletSessionError(
          'Wallet session provider use is irreversible and cannot be revoked',
        );
      }
      if (!isScopeOccupyingRecord(current)) return current;
      const next = revokedRecord(current, input.reason, nowMs);
      await this.#persistence.write(confirmationId, next);
      return next;
    });
  }

  async purgeMalformedOrExpired(nowMsInput: number): Promise<void> {
    await serialized(async () => {
      const nowMs = parseNow(nowMsInput);
      const parsedEntries = PersistenceEntriesSchema.safeParse(await this.#persistence.list());
      if (!parsedEntries.success) {
        throw new AuthenticatedWalletSessionError('Wallet session storage listing is malformed');
      }
      const entries = parsedEntries.data;
      for (const entry of entries) {
        try {
          const confirmationId = AuthenticatedWalletSessionIdSchema.parse(entry.key);
          const structurallyValidRecord = AuthenticatedWalletSessionRecordSchema.parse(entry.value);
          if (structurallyValidRecord.transcript.confirmationId !== confirmationId) {
            await this.#persistence.remove(entry.key);
            continue;
          }
          if (
            structurallyValidRecord.transcript.extensionId !== this.#config.extensionId ||
            structurallyValidRecord.transcript.signerOrigin !== this.#config.signerOrigin
          ) {
            continue;
          }
          const record = await validateAuthenticatedWalletSessionRecord(structurallyValidRecord, {
            ...this.#config,
            nowMs,
          });
          if (nowMs >= recordExpiry(record)) {
            await this.#persistence.remove(entry.key);
          }
        } catch (error) {
          if (error instanceof AuthenticatedWalletSessionClockError) throw error;
          await this.#persistence.remove(entry.key);
        }
      }
    });
  }
}
