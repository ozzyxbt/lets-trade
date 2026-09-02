import { bytesToBase64, bytesToHex, sha256 } from '@desk/domain';
import { z } from 'zod';

import {
  sameWalletContextBinding,
  verifyWalletConfirmationProof,
  walletConfirmationChallengeFromTranscript,
  WalletConfirmationTranscriptSchema,
  type WalletConfirmationTranscript,
  type WalletContextBinding,
} from './wallet-session';
import {
  sameAuthenticatedDocument,
  type AuthenticatedDocumentBinding,
} from './authenticated-document';

const NonnegativeSafeIntegerSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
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

const ActiveRecordSchema = z
  .object({
    version: z.literal(1),
    revision: z.literal(1),
    phase: z.literal('active'),
    transcript: WalletConfirmationTranscriptSchema,
    challengeDigestHex: DigestSchema,
    activatedAtMs: NonnegativeSafeIntegerSchema,
    proof: z
      .object({
        address: z.string().min(1).max(64),
        signedMessageBase64: z.string().min(4).max(16_384),
        signatureBase64: z.string().min(4).max(128),
      })
      .strict(),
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

export type RevokeAuthenticatedWalletSessionInput = Readonly<{
  confirmationId: string;
  reason: AuthenticatedWalletSessionRevocationReason;
  nowMs: number;
}>;

const AUTHORITY_QUEUES = new Map<string, Promise<void>>();

async function serialized<T>(authorityKey: string, task: () => Promise<T>): Promise<T> {
  const previous = AUTHORITY_QUEUES.get(authorityKey) ?? Promise.resolve();
  let release = (): void => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => current);
  AUTHORITY_QUEUES.set(authorityKey, tail);
  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (AUTHORITY_QUEUES.get(authorityKey) === tail) AUTHORITY_QUEUES.delete(authorityKey);
  }
}

function parseNow(nowMs: number): number {
  const parsed = NonnegativeSafeIntegerSchema.safeParse(nowMs);
  if (!parsed.success) {
    throw new AuthenticatedWalletSessionError('Wallet session clock is invalid');
  }
  return parsed.data;
}

async function challengeDigestHex(transcript: WalletConfirmationTranscript): Promise<string> {
  const challenge = walletConfirmationChallengeFromTranscript(transcript);
  return bytesToHex(await sha256(challenge.message));
}

function recordExpiry(record: AuthenticatedWalletSessionRecord): number {
  return record.phase === 'pending'
    ? record.transcript.expiresAtMs
    : record.transcript.sessionExpiresAtMs;
}

function isLiveRecord(
  record: AuthenticatedWalletSessionRecord,
): record is PendingAuthenticatedWalletSessionRecord | ActiveAuthenticatedWalletSessionRecord {
  return record.phase === 'pending' || record.phase === 'active';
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
  if (record.phase === 'active') {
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
 * This coordinator intentionally exposes no provider invocation and no prompt
 * authorization claim. `requireActivePrelaunch` is a snapshot only; a future
 * provider-time integration must add a serialized, request-bound use claim so
 * revocation cannot race a wallet prompt.
 */
export class AuthenticatedWalletSessionCoordinator {
  readonly #persistence: AuthenticatedWalletSessionPersistence;
  readonly #config: AuthenticatedWalletSessionConfig;
  readonly #authorityKey: string;
  readonly #createConfirmationId: () => string;
  readonly #createNonceBase64: () => string;

  constructor(
    persistence: AuthenticatedWalletSessionPersistence,
    config: AuthenticatedWalletSessionConfig,
    randomness: Readonly<{
      createConfirmationId?: () => string;
      createNonceBase64?: () => string;
    }> = {},
  ) {
    this.#persistence = persistence;
    this.#config = config;
    this.#authorityKey = `${config.extensionId}\n${config.signerOrigin}`;
    this.#createConfirmationId = randomness.createConfirmationId ?? (() => crypto.randomUUID());
    this.#createNonceBase64 =
      randomness.createNonceBase64 ??
      (() => {
        const bytes = crypto.getRandomValues(new Uint8Array(32));
        return bytesToBase64(bytes);
      });
  }

  async #currentRecords(nowMs: number): Promise<AuthenticatedWalletSessionRecord[]> {
    const parsedEntries = PersistenceEntriesSchema.safeParse(await this.#persistence.list());
    if (!parsedEntries.success) {
      throw new AuthenticatedWalletSessionError('Wallet session storage listing is malformed');
    }
    const entries = parsedEntries.data;
    const records: AuthenticatedWalletSessionRecord[] = [];
    let removedInvalid = false;
    for (const entry of entries) {
      try {
        const confirmationId = AuthenticatedWalletSessionIdSchema.parse(entry.key);
        const record = await validateAuthenticatedWalletSessionRecord(entry.value, {
          ...this.#config,
          nowMs,
        });
        if (record.transcript.confirmationId !== confirmationId) {
          throw new AuthenticatedWalletSessionError(
            'Wallet session storage key differs from its transcript',
          );
        }
        if (nowMs >= recordExpiry(record)) {
          await this.#persistence.remove(entry.key);
          continue;
        }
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
    return records;
  }

  async issue(
    input: IssueAuthenticatedWalletSessionInput,
  ): Promise<PendingAuthenticatedWalletSessionRecord> {
    return serialized(this.#authorityKey, async () => {
      const nowMs = parseNow(input.issuedAtMs);
      const records = await this.#currentRecords(nowMs);
      const confirmationId = AuthenticatedWalletSessionIdSchema.parse(this.#createConfirmationId());
      if (records.some((record) => record.transcript.confirmationId === confirmationId)) {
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
        .filter(isLiveRecord)
        .filter((record) => sameMarketplaceDocumentScope(record.transcript, challenge.transcript));
      if (sameScope.length > 1) {
        throw new AuthenticatedWalletSessionError(
          'Multiple live wallet sessions exist for one marketplace document',
        );
      }
      const current = sameScope[0];
      if (current !== undefined) {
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
    return serialized(this.#authorityKey, async () => {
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
      const records = await this.#currentRecords(nowMs);
      const liveSameScope = records.filter(
        (record) =>
          isLiveRecord(record) &&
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
    return serialized(this.#authorityKey, async () => {
      const nowMs = parseNow(input.nowMs);
      const records = await this.#currentRecords(nowMs);
      const scoped = records.filter(
        (record) =>
          isLiveRecord(record) &&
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
        sessionExpiresAtMs: record.transcript.sessionExpiresAtMs,
      };
      return Object.freeze(snapshot);
    });
  }

  async revoke(
    input: RevokeAuthenticatedWalletSessionInput,
  ): Promise<AuthenticatedWalletSessionRecord> {
    return serialized(this.#authorityKey, async () => {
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
      if (!isLiveRecord(current)) return current;
      const next = revokedRecord(current, input.reason, nowMs);
      await this.#persistence.write(confirmationId, next);
      return next;
    });
  }

  async purgeMalformedOrExpired(nowMsInput: number): Promise<void> {
    await serialized(this.#authorityKey, async () => {
      const nowMs = parseNow(nowMsInput);
      const parsedEntries = PersistenceEntriesSchema.safeParse(await this.#persistence.list());
      if (!parsedEntries.success) {
        throw new AuthenticatedWalletSessionError('Wallet session storage listing is malformed');
      }
      const entries = parsedEntries.data;
      for (const entry of entries) {
        try {
          const confirmationId = AuthenticatedWalletSessionIdSchema.parse(entry.key);
          const record = await validateAuthenticatedWalletSessionRecord(entry.value, {
            ...this.#config,
            nowMs,
          });
          if (
            record.transcript.confirmationId !== confirmationId ||
            nowMs >= recordExpiry(record)
          ) {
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
