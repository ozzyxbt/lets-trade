import { base64ToBytes, bytesToHex, encodeBase58, sha256 } from '@desk/domain';
import type { TrustedSignerResult } from '@desk/wallet-transport';
import { z } from 'zod';

import {
  ReviewedApiIntentSigningCommandSchema,
  ReviewedOfferSigningCommandSchema,
  validateReviewedApiIntentSigningCommand,
  validateReviewedOfferSigningCommand,
  type ReviewedApiIntentSigningCommand,
  type ReviewedOfferSigningCommand,
  type ValidatedReviewedMessage,
} from '../bridge/reviewed-message-signing';
import {
  AuthenticatedDocumentBindingSchema,
  type AuthenticatedDocumentBinding,
} from '../bridge/authenticated-document';
import {
  AuthenticatedWalletSessionReferenceSchema,
  authenticatedWalletSessionReferenceFromSnapshot,
  authenticatedWalletSessionSnapshotFromReference,
} from '../bridge/authenticated-wallet-session-reference';
import type { AuthenticatedWalletSessionPrelaunchSnapshot } from '../bridge/authenticated-wallet-session';
import {
  markTrustedSignerCancelledPendingAck,
  markTrustedSignerConsumedPendingAck,
  TrustedSignerLaunchAuthorizationReceiptSchema,
  TrustedSignerLaunchBoundsSchema,
  TrustedSignerOuterCorrelationSchema,
  TrustedSignerPersistenceReceiptSchema,
  type CancelledPendingAckTrustedSignerOuterCorrelation,
  type ConsumedPendingAckTrustedSignerOuterCorrelation,
  type TrustedSignerCancellation,
  type TrustedSignerHandoffController,
  type TrustedSignerOuterCorrelation,
} from '../bridge/trusted-signer-handoff';
import { TrustedSignerTerminalOutcomeUnavailableError } from '../bridge/trusted-signer-runtime';
import { assertWalletMessageSignatureAuthentic } from '../bridge/transaction-integrity';
import { WalletContextBindingSchema, type WalletContextBinding } from '../bridge/wallet-session';
import { WorkflowSerialExecutor } from './workflow-execution';
import {
  assertTrustedSignerRequestMatchesWorkflow,
  messageTrustedSignerExpectation,
  type TrustedSignerWorkflowExpectation,
} from './trusted-signer-workflow';

export const REVIEWED_MESSAGE_WORKFLOW_VERSION = 4 as const;
export const MAX_REVIEWED_MESSAGE_WORKFLOW_TTL_MS = 24 * 60 * 60_000;
const STORAGE_PREFIX = 'desk:reviewed-message:v4:';
const STORAGE_FAMILY_PREFIX = 'desk:reviewed-message:';

export type ReviewedMessageSigningCommand =
  | ReviewedOfferSigningCommand
  | ReviewedApiIntentSigningCommand;

const SigningIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9._:-]+$/);
const HexDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const NonnegativeSafeIntegerSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Base64Schema = z
  .string()
  .min(4)
  .max(16_384)
  .refine((value) => {
    try {
      return base64ToBytes(value).length > 0;
    } catch {
      return false;
    }
  }, 'Expected bounded base64');
const SignatureBase64Schema = Base64Schema.refine(
  (value) => base64ToBytes(value).length === 64,
  'Expected a 64-byte signature',
);

const PromptClaimSchema = z
  .object({
    phase: z.literal('prelaunch'),
    requestId: z.string().uuid(),
    requestedAtMs: NonnegativeSafeIntegerSchema,
    walletSession: AuthenticatedWalletSessionReferenceSchema,
  })
  .strict();
const CompletionSchema = z
  .object({
    address: z.string(),
    signedMessageBase64: Base64Schema,
    signatureBase64: SignatureBase64Schema,
    signatureBase58: z.string().min(32).max(128),
    completedAtMs: z.number().int().nonnegative(),
  })
  .strict();
const RawRecordSchema = z
  .object({
    version: z.literal(REVIEWED_MESSAGE_WORKFLOW_VERSION),
    signingId: SigningIdSchema,
    revision: z.number().int().nonnegative(),
    bindingDigest: HexDigestSchema,
    messageDigest: HexDigestSchema,
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().positive(),
    authenticatedDocument: AuthenticatedDocumentBindingSchema,
    command: z.unknown(),
    expectedAddress: z.string(),
    expectedMessageBase64: Base64Schema,
    promptClaim: PromptClaimSchema.nullable(),
    promptClaimBindingDigest: HexDigestSchema.nullable(),
    trustedSignerHandoff: TrustedSignerOuterCorrelationSchema.nullable(),
    trustedSignerHandoffBindingDigest: HexDigestSchema.nullable(),
    completion: CompletionSchema.nullable(),
  })
  .strict();

export type ReviewedMessagePromptClaim = z.infer<typeof PromptClaimSchema>;
export type ReviewedMessageCompletion = z.infer<typeof CompletionSchema>;
export type ReviewedMessageWorkflowRecord = Readonly<{
  version: typeof REVIEWED_MESSAGE_WORKFLOW_VERSION;
  signingId: string;
  revision: number;
  bindingDigest: string;
  messageDigest: string;
  createdAtMs: number;
  updatedAtMs: number;
  expiresAtMs: number;
  authenticatedDocument: AuthenticatedDocumentBinding;
  command: ReviewedMessageSigningCommand;
  expectedAddress: string;
  expectedMessageBase64: string;
  promptClaim: ReviewedMessagePromptClaim | null;
  promptClaimBindingDigest: string | null;
  trustedSignerHandoff: TrustedSignerOuterCorrelation | null;
  trustedSignerHandoffBindingDigest: string | null;
  completion: ReviewedMessageCompletion | null;
}>;

export type InterruptedReviewedMessagePrompt = Readonly<{
  signingId: string;
  authenticatedDocument: AuthenticatedDocumentBinding;
  reviewedMessage: ReviewedMessageSigningCommand;
  requestedAtMs: number;
  /** Safe public recovery hint; exact transport correlation remains private. */
  trustedSignerHandoffPhase: TrustedSignerOuterCorrelation['phase'] | null;
}>;

export type ReviewedMessageTrustedSignerController = Pick<
  TrustedSignerHandoffController,
  'start' | 'recoverOutcome' | 'acknowledgeDurablyConsumed' | 'acknowledgeDurablyCancelled'
>;

export type ReviewedMessageTrustedSignerIntegration = Readonly<{
  controller: ReviewedMessageTrustedSignerController;
  /** Immutable extension configuration; never derive either value from a request. */
  signerOrigin: string;
  extensionId: string;
}>;

type ReviewedMessageTrustedSignerCommonInput = Readonly<{
  signingId: string;
  command: ReviewedMessageSigningCommand;
  authenticatedDocument: AuthenticatedDocumentBinding;
  validated: ValidatedReviewedMessage;
  expiresAtMs: number;
}>;

export type LaunchReviewedMessageTrustedSignerInput = ReviewedMessageTrustedSignerCommonInput &
  Readonly<{
    walletSession: AuthenticatedWalletSessionPrelaunchSnapshot;
    /** Re-authenticate the exact active reviewed document immediately before navigation. */
    assertLaunchContext: (authenticatedDocument: AuthenticatedDocumentBinding) => Promise<void>;
  }>;

export type RecoverReviewedMessageTrustedSignerInput = ReviewedMessageTrustedSignerCommonInput &
  Readonly<{
    /** Fresh page/domain check for zero-prompt pull recovery; no wallet session is required. */
    assertRecoveryContext: (authenticatedDocument: AuthenticatedDocumentBinding) => Promise<void>;
    assertPostPrompt: () => Promise<ValidatedReviewedMessage>;
  }>;

export type ReviewedMessageTrustedSignerRecovery =
  | Readonly<{ status: 'completed'; completion: ReviewedMessageCompletion }>
  | Readonly<{ status: 'cancelled'; cancellation: TrustedSignerCancellation }>;

export type ReviewedMessageTrustedSignerAbandonment =
  | Readonly<{ status: 'abandoned' }>
  | Readonly<{ status: 'cancelled'; cancellation: TrustedSignerCancellation }>;

export type ReviewedMessageTrustedSignerPromptStartContext = Readonly<{
  signingId: string;
  command: ReviewedMessageSigningCommand;
  authenticatedDocument: AuthenticatedDocumentBinding;
  validated: ValidatedReviewedMessage;
  walletSession: AuthenticatedWalletSessionPrelaunchSnapshot;
  expectedSignerTabId: number;
}>;

export type AuthorizeReviewedMessageTrustedSignerPromptStartInput = Readonly<{
  requestId: string;
  requestDigestHex: string;
  request: unknown;
  /** Runtime clock captured for this exact PROMPT_STARTED attempt. */
  providerTimeMs: number;
  /** Re-check live protocol, linked workflow, signer ownership, and page state. */
  assertCurrentWorkflowContext: (
    context: ReviewedMessageTrustedSignerPromptStartContext,
  ) => Promise<void>;
  /** Irreversibly claim the exact persisted wallet session before browser authorization. */
  claimWalletSessionUse: (context: ReviewedMessageTrustedSignerPromptStartContext) => Promise<void>;
  /** Browser/session proof run immediately before and after the capability commit. */
  assertFinalBrowserContext: (
    context: ReviewedMessageTrustedSignerPromptStartContext,
  ) => Promise<void>;
  /** Irreversibly commits the capability burn under the outer workflow lock. */
  commitPromptStarted: () => Promise<void>;
}>;

export interface ReviewedMessageWorkflowStorage {
  get(key: string): Promise<Record<string, unknown>>;
  getAll?(): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

export class ReviewedMessageWorkflowError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ReviewedMessageWorkflowError';
    this.code = code;
  }
}

function parseCommand(raw: unknown): ReviewedMessageSigningCommand {
  const offer = ReviewedOfferSigningCommandSchema.safeParse(raw);
  return offer.success ? offer.data : ReviewedApiIntentSigningCommandSchema.parse(raw);
}

function reviewedMessageWalletContextBinding(
  command: ReviewedMessageSigningCommand,
): WalletContextBinding {
  return WalletContextBindingSchema.parse({
    tabId: command.tabId,
    origin: command.origin,
    routeKey: command.routeKey,
    targetMint: command.targetMint,
    chain: command.chain,
  });
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
    .join(',')}}`;
}

async function digestUtf8(value: string): Promise<string> {
  return bytesToHex(await sha256(new TextEncoder().encode(value)));
}

async function bindingDigest(input: {
  signingId: string;
  command: ReviewedMessageSigningCommand;
  authenticatedDocument: AuthenticatedDocumentBinding;
  expectedAddress: string;
  expectedMessageBase64: string;
  expiresAtMs: number;
}): Promise<string> {
  return digestUtf8(
    stableJson([
      REVIEWED_MESSAGE_WORKFLOW_VERSION,
      input.signingId,
      input.authenticatedDocument,
      input.command,
      input.expectedAddress,
      input.expectedMessageBase64,
      input.expiresAtMs,
    ]),
  );
}

async function trustedSignerHandoffBindingDigest(
  workflowBindingDigest: string,
  handoff: TrustedSignerOuterCorrelation,
): Promise<string> {
  return digestUtf8(
    stableJson(['desk:reviewed-message-trusted-signer-handoff:v1', workflowBindingDigest, handoff]),
  );
}

async function promptClaimBindingDigest(
  workflowBindingDigest: string,
  claim: ReviewedMessagePromptClaim,
): Promise<string> {
  return digestUtf8(
    stableJson(['desk:reviewed-message-prompt-claim:v2', workflowBindingDigest, claim]),
  );
}

export function createReviewedMessagePromptPrelaunchClaim(input: {
  record: ReviewedMessageWorkflowRecord;
  requestId: string;
  requestedAtMs: number;
  walletSession: AuthenticatedWalletSessionPrelaunchSnapshot;
}): ReviewedMessagePromptClaim {
  return PromptClaimSchema.parse({
    phase: 'prelaunch',
    requestId: input.requestId,
    requestedAtMs: input.requestedAtMs,
    walletSession: authenticatedWalletSessionReferenceFromSnapshot({
      session: input.walletSession,
      expectedAddress: input.record.expectedAddress,
      binding: reviewedMessageWalletContextBinding(input.record.command),
      authenticatedDocument: input.record.authenticatedDocument,
      nowMs: input.requestedAtMs,
    }),
  });
}

export async function bindReviewedMessageTrustedSignerHandoff(input: {
  record: ReviewedMessageWorkflowRecord;
  handoff: TrustedSignerOuterCorrelation | null;
}): Promise<
  Pick<ReviewedMessageWorkflowRecord, 'trustedSignerHandoff' | 'trustedSignerHandoffBindingDigest'>
> {
  const handoff =
    input.handoff === null ? null : TrustedSignerOuterCorrelationSchema.parse(input.handoff);
  return {
    trustedSignerHandoff: handoff,
    trustedSignerHandoffBindingDigest:
      handoff === null
        ? null
        : await trustedSignerHandoffBindingDigest(input.record.bindingDigest, handoff),
  };
}

export async function parseReviewedMessageWorkflowRecord(
  raw: unknown,
  nowMs = Date.now(),
): Promise<ReviewedMessageWorkflowRecord> {
  const parsed = RawRecordSchema.parse(raw);
  const command = parseCommand(parsed.command);
  const record: ReviewedMessageWorkflowRecord = { ...parsed, command };
  if (
    record.createdAtMs > record.updatedAtMs ||
    record.updatedAtMs > record.expiresAtMs ||
    record.expiresAtMs - record.createdAtMs > MAX_REVIEWED_MESSAGE_WORKFLOW_TTL_MS ||
    nowMs >= record.expiresAtMs ||
    record.createdAtMs > nowMs + 60_000
  ) {
    throw new ReviewedMessageWorkflowError(
      'MESSAGE_WORKFLOW_EXPIRED',
      'Reviewed message workflow TTL is invalid or expired.',
    );
  }
  if (record.expectedAddress !== command.address) {
    throw new ReviewedMessageWorkflowError(
      'MESSAGE_WORKFLOW_TAMPERED',
      'Persisted message signer differs from its reviewed command.',
    );
  }
  const expectedMessage = base64ToBytes(record.expectedMessageBase64);
  if (record.messageDigest !== bytesToHex(await sha256(expectedMessage))) {
    throw new ReviewedMessageWorkflowError(
      'MESSAGE_WORKFLOW_TAMPERED',
      'Persisted reviewed message digest differs from its exact bytes.',
    );
  }
  const expectedBinding = await bindingDigest({
    signingId: record.signingId,
    authenticatedDocument: record.authenticatedDocument,
    command,
    expectedAddress: record.expectedAddress,
    expectedMessageBase64: record.expectedMessageBase64,
    expiresAtMs: record.expiresAtMs,
  });
  if (
    expectedBinding !== record.bindingDigest ||
    (record.promptClaim && record.completion) ||
    (record.promptClaim !== null &&
      (record.promptClaim.requestedAtMs < record.createdAtMs ||
        record.promptClaim.requestedAtMs < record.promptClaim.walletSession.prelaunchVerifiedAtMs ||
        record.promptClaim.requestedAtMs > record.updatedAtMs ||
        record.promptClaim.requestedAtMs >= record.promptClaim.walletSession.sessionExpiresAtMs))
  ) {
    throw new ReviewedMessageWorkflowError(
      'MESSAGE_WORKFLOW_TAMPERED',
      'Persisted reviewed message binding or claim state was tampered.',
    );
  }
  if (
    (record.promptClaim === null) !== (record.promptClaimBindingDigest === null) ||
    (record.promptClaim !== null &&
      record.promptClaimBindingDigest !==
        (await promptClaimBindingDigest(record.bindingDigest, record.promptClaim)))
  ) {
    throw new ReviewedMessageWorkflowError(
      'MESSAGE_WORKFLOW_TAMPERED',
      'Persisted reviewed message prompt binding was tampered.',
    );
  }
  if (
    (record.trustedSignerHandoff === null) !==
    (record.trustedSignerHandoffBindingDigest === null)
  ) {
    throw new ReviewedMessageWorkflowError(
      'MESSAGE_WORKFLOW_TAMPERED',
      'Trusted signer handoff binding is incomplete.',
    );
  }
  if (record.trustedSignerHandoff !== null) {
    const handoff = record.trustedSignerHandoff;
    if (
      record.trustedSignerHandoffBindingDigest !==
        (await trustedSignerHandoffBindingDigest(record.bindingDigest, handoff)) ||
      handoff.operation !== 'signMessage' ||
      handoff.expectedAddress !== record.expectedAddress ||
      handoff.payloadDigestHex !== record.messageDigest ||
      handoff.issuedAtMs > record.updatedAtMs ||
      (handoff.phase !== 'issued' && handoff.launchAttemptedAtMs > record.updatedAtMs) ||
      (handoff.phase === 'consumed_pending_ack' && handoff.consumedAtMs > record.updatedAtMs) ||
      (handoff.phase === 'cancelled_pending_ack' && handoff.cancelledAtMs > record.updatedAtMs) ||
      handoff.recoveryExpiresAtMs > record.expiresAtMs ||
      nowMs >= handoff.recoveryExpiresAtMs
    ) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_TAMPERED',
        'Persisted trusted signer handoff differs from the reviewed message.',
      );
    }
    if (handoff.phase === 'consumed_pending_ack') {
      if (record.promptClaim !== null || record.completion === null) {
        throw new ReviewedMessageWorkflowError(
          'MESSAGE_WORKFLOW_TAMPERED',
          'Consumed trusted signer handoff lacks an atomic persisted completion.',
        );
      }
    } else if (handoff.phase === 'cancelled_pending_ack') {
      if (record.promptClaim !== null || record.completion !== null) {
        throw new ReviewedMessageWorkflowError(
          'MESSAGE_WORKFLOW_TAMPERED',
          'Cancelled trusted signer handoff must atomically abandon its prompt claim.',
        );
      }
    } else if (
      record.promptClaim === null ||
      record.promptClaim.requestId !== handoff.requestId ||
      handoff.issuedAtMs < record.promptClaim.walletSession.prelaunchVerifiedAtMs ||
      handoff.issuedAtMs < record.promptClaim.requestedAtMs ||
      handoff.issuedAtMs >= record.promptClaim.walletSession.sessionExpiresAtMs ||
      handoff.expiresAtMs > record.promptClaim.walletSession.sessionExpiresAtMs ||
      (handoff.phase === 'launch_attempted' &&
        handoff.launchAttemptedAtMs >= record.promptClaim.walletSession.sessionExpiresAtMs) ||
      record.completion !== null
    ) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_TAMPERED',
        'Live trusted signer handoff lacks its exact prelaunch prompt claim.',
      );
    }
  }
  if (record.completion !== null) {
    if (
      record.completion.address !== record.expectedAddress ||
      record.completion.completedAtMs < record.createdAtMs ||
      record.completion.completedAtMs > record.updatedAtMs ||
      encodeBase58(base64ToBytes(record.completion.signatureBase64)) !==
        record.completion.signatureBase58
    ) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_TAMPERED',
        'Persisted message completion metadata is invalid.',
      );
    }
    await assertWalletMessageSignatureAuthentic({
      expectedMessage,
      signedMessageBase64: record.completion.signedMessageBase64,
      signatureBase64: record.completion.signatureBase64,
      expectedSigner: record.expectedAddress,
    });
  }
  return record;
}

export async function createReviewedMessageWorkflowRecord(input: {
  signingId: string;
  command: ReviewedMessageSigningCommand;
  authenticatedDocument: AuthenticatedDocumentBinding;
  validated: ValidatedReviewedMessage;
  expiresAtMs: number;
  nowMs?: number;
}): Promise<ReviewedMessageWorkflowRecord> {
  const nowMs = input.nowMs ?? Date.now();
  const signingId = SigningIdSchema.parse(input.signingId);
  const command = parseCommand(input.command);
  const authenticatedDocument = AuthenticatedDocumentBindingSchema.parse(
    input.authenticatedDocument,
  );
  const expectedMessage = base64ToBytes(input.validated.messageBase64);
  if (
    input.validated.expectedAddress !== command.address ||
    input.validated.messageBase64.length > 16_384
  ) {
    throw new ReviewedMessageWorkflowError(
      'MESSAGE_WORKFLOW_TAMPERED',
      'Validated message differs from its reviewed signer command.',
    );
  }
  const record = {
    version: REVIEWED_MESSAGE_WORKFLOW_VERSION,
    signingId,
    revision: 0,
    bindingDigest: await bindingDigest({
      signingId,
      authenticatedDocument,
      command,
      expectedAddress: input.validated.expectedAddress,
      expectedMessageBase64: input.validated.messageBase64,
      expiresAtMs: input.expiresAtMs,
    }),
    messageDigest: bytesToHex(await sha256(expectedMessage)),
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    expiresAtMs: input.expiresAtMs,
    authenticatedDocument,
    command,
    expectedAddress: input.validated.expectedAddress,
    expectedMessageBase64: input.validated.messageBase64,
    promptClaim: null,
    promptClaimBindingDigest: null,
    trustedSignerHandoff: null,
    trustedSignerHandoffBindingDigest: null,
    completion: null,
  };
  return parseReviewedMessageWorkflowRecord(record, nowMs);
}

export async function updateReviewedMessageWorkflowRecord(
  current: ReviewedMessageWorkflowRecord,
  changes: Partial<Pick<ReviewedMessageWorkflowRecord, 'completion'>> & {
    promptClaim?: ReviewedMessagePromptClaim | null;
    trustedSignerHandoff?: TrustedSignerOuterCorrelation | null;
  },
  nowMs: number,
): Promise<ReviewedMessageWorkflowRecord> {
  if (!Number.isSafeInteger(nowMs) || nowMs < current.updatedAtMs) {
    throw new ReviewedMessageWorkflowError(
      'MESSAGE_WORKFLOW_CHANGED',
      'Reviewed message workflow clock moved backwards before update.',
    );
  }
  const { promptClaim, trustedSignerHandoff, ...otherChanges } = changes;
  const normalizedPromptClaim =
    promptClaim === undefined
      ? current.promptClaim
      : promptClaim === null
        ? null
        : PromptClaimSchema.parse(promptClaim);
  const normalizedPromptClaimBindingDigest =
    normalizedPromptClaim === null
      ? null
      : await promptClaimBindingDigest(current.bindingDigest, normalizedPromptClaim);
  const handoffChanges =
    trustedSignerHandoff === undefined
      ? {
          trustedSignerHandoff: current.trustedSignerHandoff,
          trustedSignerHandoffBindingDigest: current.trustedSignerHandoffBindingDigest,
        }
      : await bindReviewedMessageTrustedSignerHandoff({
          record: current,
          handoff: trustedSignerHandoff,
        });
  return parseReviewedMessageWorkflowRecord(
    {
      ...current,
      ...otherChanges,
      promptClaim: normalizedPromptClaim,
      promptClaimBindingDigest: normalizedPromptClaimBindingDigest,
      ...handoffChanges,
      revision: current.revision + 1,
      updatedAtMs: nowMs,
    },
    nowMs,
  );
}

function handoffIdentity(handoff: TrustedSignerOuterCorrelation): string {
  return stableJson({
    version: handoff.version,
    requestId: handoff.requestId,
    requestDigestHex: handoff.requestDigestHex,
    operation: handoff.operation,
    expectedAddress: handoff.expectedAddress,
    payloadDigestHex: handoff.payloadDigestHex,
    expectedSignerTabId: handoff.expectedSignerTabId,
    issuedAtMs: handoff.issuedAtMs,
    expiresAtMs: handoff.expiresAtMs,
    recoveryExpiresAtMs: handoff.recoveryExpiresAtMs,
  });
}

function assertTrustedSignerHandoffTransition(
  current: ReviewedMessageWorkflowRecord,
  next: ReviewedMessageWorkflowRecord,
): void {
  if (
    current.promptClaim !== null &&
    next.promptClaim !== null &&
    stableJson(current.promptClaim) !== stableJson(next.promptClaim)
  ) {
    throw new ReviewedMessageWorkflowError(
      'MESSAGE_WORKFLOW_CHANGED',
      'Reviewed message prelaunch claim identity cannot be replaced in place.',
    );
  }
  const before = current.trustedSignerHandoff;
  const after = next.trustedSignerHandoff;
  if (stableJson(before) === stableJson(after)) return;
  const sameIdentity =
    before !== null && after !== null && handoffIdentity(before) === handoffIdentity(after);
  const allowed =
    (before === null && after?.phase === 'issued') ||
    (before?.phase === 'issued' && after === null) ||
    (sameIdentity && before?.phase === 'issued' && after?.phase === 'launch_attempted') ||
    (sameIdentity &&
      before?.phase === 'launch_attempted' &&
      after?.phase === 'consumed_pending_ack') ||
    (sameIdentity &&
      before?.phase === 'launch_attempted' &&
      after?.phase === 'cancelled_pending_ack') ||
    ((before?.phase === 'consumed_pending_ack' || before?.phase === 'cancelled_pending_ack') &&
      after === null);
  if (!allowed) {
    throw new ReviewedMessageWorkflowError(
      'MESSAGE_WORKFLOW_CHANGED',
      'Trusted signer handoff changed outside its fail-closed transition order.',
    );
  }
}

class ChromeReviewedMessageWorkflowStorage implements ReviewedMessageWorkflowStorage {
  async get(key: string): Promise<Record<string, unknown>> {
    return chrome.storage.local.get(key);
  }

  async set(items: Record<string, unknown>): Promise<void> {
    await chrome.storage.local.set(items);
  }

  async getAll(): Promise<Record<string, unknown>> {
    return chrome.storage.local.get(null);
  }

  async remove(key: string): Promise<void> {
    await chrome.storage.local.remove(key);
  }
}

export class ReviewedMessageWorkflowStore {
  readonly #storage: ReviewedMessageWorkflowStorage;
  readonly #now: () => number;

  constructor(
    storage: ReviewedMessageWorkflowStorage = new ChromeReviewedMessageWorkflowStorage(),
    now: () => number = Date.now,
  ) {
    this.#storage = storage;
    this.#now = now;
  }

  #key(signingId: string): string {
    return `${STORAGE_PREFIX}${SigningIdSchema.parse(signingId)}`;
  }

  #assertCanonicalStorageKey(key: string, record: ReviewedMessageWorkflowRecord): void {
    if (key !== this.#key(record.signingId)) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_TAMPERED',
        'Reviewed message storage key differs from its embedded signing ID.',
      );
    }
  }

  async get(signingId: string): Promise<ReviewedMessageWorkflowRecord | null> {
    const key = this.#key(signingId);
    const values = await this.#storage.get(key);
    if (!(key in values)) return null;
    const record = await parseReviewedMessageWorkflowRecord(values[key], this.#now());
    this.#assertCanonicalStorageKey(key, record);
    return record;
  }

  /** Provider-time lookup with no request-id-only or digest-only fallback. */
  async findExactTrustedSignerLaunch(
    rawRequestId: string,
    rawRequestDigestHex: string,
  ): Promise<ReviewedMessageWorkflowRecord> {
    const requestId = z.string().uuid().parse(rawRequestId);
    const requestDigestHex = HexDigestSchema.parse(rawRequestDigestHex);
    if (!this.#storage.getAll) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Reviewed message storage cannot resolve an exact trusted signer launch.',
      );
    }
    const values = await this.#storage.getAll();
    const exact: ReviewedMessageWorkflowRecord[] = [];
    let partialCollision = false;
    for (const [key, raw] of Object.entries(values)) {
      if (!key.startsWith(STORAGE_PREFIX)) continue;
      let record: ReviewedMessageWorkflowRecord;
      try {
        record = await parseReviewedMessageWorkflowRecord(raw, this.#now());
        this.#assertCanonicalStorageKey(key, record);
      } catch {
        throw new ReviewedMessageWorkflowError(
          'MESSAGE_WORKFLOW_CHANGED',
          'Reviewed message storage is malformed during trusted signer authorization.',
        );
      }
      const handoff = record.trustedSignerHandoff;
      if (handoff === null) continue;
      const requestIdMatches = handoff.requestId === requestId;
      const digestMatches = handoff.requestDigestHex === requestDigestHex;
      if (requestIdMatches !== digestMatches) partialCollision = true;
      if (requestIdMatches && digestMatches) exact.push(record);
    }
    if (partialCollision) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_COLLISION',
        'Trusted signer request ID and digest partially collide with another reviewed message.',
      );
    }
    if (exact.length !== 1) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_COLLISION',
        'Trusted signer request does not identify exactly one reviewed message workflow.',
      );
    }
    const record = exact[0]!;
    if (record.trustedSignerHandoff?.phase !== 'launch_attempted') {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Trusted signer request is not bound to an exact launched reviewed message workflow.',
      );
    }
    return record;
  }

  async create(record: ReviewedMessageWorkflowRecord): Promise<void> {
    if ((await this.get(record.signingId)) !== null) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_COLLISION',
        'Reviewed message workflow already exists.',
      );
    }
    const parsed = await parseReviewedMessageWorkflowRecord(record, this.#now());
    if (
      parsed.revision !== 0 ||
      parsed.promptClaim !== null ||
      parsed.promptClaimBindingDigest !== null ||
      parsed.trustedSignerHandoff !== null ||
      parsed.completion !== null
    ) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Reviewed message workflow creation must start without side-effect state.',
      );
    }
    await this.#storage.set({ [this.#key(record.signingId)]: parsed });
  }

  /**
   * First-write form used by trusted-signer launch. The deterministic workflow
   * ID is never persisted in an empty prompt-eligible state: absence becomes a
   * fully digest-bound prelaunch claim in one storage write.
   */
  async createPromptClaimed(record: ReviewedMessageWorkflowRecord): Promise<void> {
    if ((await this.get(record.signingId)) !== null) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_COLLISION',
        'Reviewed message workflow already exists.',
      );
    }
    const parsed = await parseReviewedMessageWorkflowRecord(record, this.#now());
    if (
      parsed.revision !== 1 ||
      parsed.promptClaim === null ||
      parsed.promptClaimBindingDigest === null ||
      parsed.trustedSignerHandoff !== null ||
      parsed.trustedSignerHandoffBindingDigest !== null ||
      parsed.completion !== null
    ) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Claimed reviewed message workflow creation has invalid side-effect state.',
      );
    }
    await this.#storage.set({ [this.#key(record.signingId)]: parsed });
  }

  async replace(
    expected: ReviewedMessageWorkflowRecord,
    next: ReviewedMessageWorkflowRecord,
  ): Promise<void> {
    const current = await this.get(expected.signingId);
    if (
      current === null ||
      current.revision !== expected.revision ||
      current.bindingDigest !== expected.bindingDigest ||
      current.trustedSignerHandoffBindingDigest !== expected.trustedSignerHandoffBindingDigest ||
      current.promptClaimBindingDigest !== expected.promptClaimBindingDigest ||
      stableJson(current.promptClaim) !== stableJson(expected.promptClaim) ||
      next.signingId !== expected.signingId ||
      next.bindingDigest !== expected.bindingDigest ||
      next.revision !== expected.revision + 1
    ) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Reviewed message workflow changed concurrently.',
      );
    }
    const parsed = await parseReviewedMessageWorkflowRecord(next, this.#now());
    assertTrustedSignerHandoffTransition(current, parsed);
    await this.#storage.set({
      [this.#key(next.signingId)]: parsed,
    });
  }

  async assertUnchanged(
    expected: ReviewedMessageWorkflowRecord,
  ): Promise<ReviewedMessageWorkflowRecord> {
    const current = await this.get(expected.signingId);
    if (
      current === null ||
      current.revision !== expected.revision ||
      current.bindingDigest !== expected.bindingDigest ||
      current.trustedSignerHandoffBindingDigest !== expected.trustedSignerHandoffBindingDigest ||
      current.promptClaimBindingDigest !== expected.promptClaimBindingDigest ||
      stableJson(current.promptClaim) !== stableJson(expected.promptClaim)
    ) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Reviewed message workflow changed before a wallet side effect.',
      );
    }
    return current;
  }

  async remove(signingId: string): Promise<void> {
    const current = await this.get(signingId);
    if (current !== null && current.trustedSignerHandoff !== null) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Live trusted signer handoff must be terminalized before workflow removal.',
      );
    }
    await this.#storage.remove(this.#key(signingId));
  }

  /**
   * Exact whole-record abandonment for an issued request that never launched,
   * or after the caller has independently proved an ambiguous launched session
   * has no terminal outcome. This never creates a prompt-eligible empty record.
   */
  async removeAfterTrustedSignerAbandonment(
    expected: ReviewedMessageWorkflowRecord,
  ): Promise<void> {
    const phase = expected.trustedSignerHandoff?.phase;
    const current = await this.get(expected.signingId);
    if (
      (phase !== 'issued' && phase !== 'launch_attempted') ||
      current === null ||
      current.revision !== expected.revision ||
      current.bindingDigest !== expected.bindingDigest ||
      current.trustedSignerHandoffBindingDigest !== expected.trustedSignerHandoffBindingDigest ||
      current.promptClaimBindingDigest !== expected.promptClaimBindingDigest ||
      stableJson(current.trustedSignerHandoff) !== stableJson(expected.trustedSignerHandoff) ||
      stableJson(current.promptClaim) !== stableJson(expected.promptClaim) ||
      current.promptClaim === null ||
      current.completion !== null
    ) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Trusted signer workflow changed before exact abandonment.',
      );
    }
    await this.#storage.remove(this.#key(expected.signingId));
  }

  /**
   * Exact crash-retryable abandonment after the controller has ACKed a
   * durably authenticated cancellation. There is no intermediate empty record
   * that could become eligible for a new prompt.
   */
  async removeAfterTrustedSignerCancellation(
    expected: ReviewedMessageWorkflowRecord,
  ): Promise<void> {
    const current = await this.get(expected.signingId);
    if (
      expected.trustedSignerHandoff?.phase !== 'cancelled_pending_ack' ||
      current === null ||
      current.revision !== expected.revision ||
      current.bindingDigest !== expected.bindingDigest ||
      current.trustedSignerHandoffBindingDigest !== expected.trustedSignerHandoffBindingDigest ||
      current.promptClaimBindingDigest !== expected.promptClaimBindingDigest ||
      stableJson(current.trustedSignerHandoff) !== stableJson(expected.trustedSignerHandoff) ||
      stableJson(current.promptClaim) !== stableJson(expected.promptClaim) ||
      current.promptClaim !== null ||
      current.completion !== null
    ) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Cancelled reviewed message workflow changed before exact abandonment.',
      );
    }
    await this.#storage.remove(this.#key(expected.signingId));
  }

  async listInterrupted(): Promise<readonly InterruptedReviewedMessagePrompt[]> {
    if (!this.#storage.getAll) return [];
    const values = await this.#storage.getAll();
    const interrupted: InterruptedReviewedMessagePrompt[] = [];
    for (const [key, raw] of Object.entries(values)) {
      if (!key.startsWith(STORAGE_PREFIX)) continue;
      try {
        const record = await parseReviewedMessageWorkflowRecord(raw, this.#now());
        this.#assertCanonicalStorageKey(key, record);
        const terminalReceipt =
          record.trustedSignerHandoff?.phase === 'consumed_pending_ack' ||
          record.trustedSignerHandoff?.phase === 'cancelled_pending_ack';
        if ((record.promptClaim !== null && record.completion === null) || terminalReceipt) {
          const requestedAtMs =
            record.promptClaim?.requestedAtMs ??
            (record.trustedSignerHandoff?.phase === 'consumed_pending_ack'
              ? record.trustedSignerHandoff.consumedAtMs
              : record.trustedSignerHandoff?.phase === 'cancelled_pending_ack'
                ? record.trustedSignerHandoff.cancelledAtMs
                : record.updatedAtMs);
          interrupted.push({
            signingId: record.signingId,
            authenticatedDocument: record.authenticatedDocument,
            reviewedMessage: record.command,
            requestedAtMs,
            trustedSignerHandoffPhase: record.trustedSignerHandoff?.phase ?? null,
          });
        }
      } catch {
        await this.#storage.remove(key);
      }
    }
    return interrupted.sort((left, right) => left.requestedAtMs - right.requestedAtMs);
  }

  /** Purges only expired/malformed records; live crash claims are never auto-cleared. */
  async purgeInvalidOrExpired(): Promise<number> {
    if (!this.#storage.getAll) return 0;
    const values = await this.#storage.getAll();
    let removed = 0;
    for (const [key, raw] of Object.entries(values)) {
      if (!key.startsWith(STORAGE_FAMILY_PREFIX)) continue;
      if (!key.startsWith(STORAGE_PREFIX)) {
        // Obsolete exact-family records may retain messages, signatures, or
        // old signer claims and cannot enter the v4 nonsecret handoff model.
        await this.#storage.remove(key);
        removed += 1;
        continue;
      }
      try {
        const record = await parseReviewedMessageWorkflowRecord(raw, this.#now());
        this.#assertCanonicalStorageKey(key, record);
      } catch {
        await this.#storage.remove(key);
        removed += 1;
      }
    }
    return removed;
  }
}

export function reviewedMessageSigningId(
  command: ReviewedMessageSigningCommand,
  validated: ValidatedReviewedMessage & { offerHash?: string },
): string {
  if (command.type === 'SIGN_REVIEWED_OFFER') {
    if (!validated.offerHash) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_TAMPERED',
        'Reviewed offer hash is missing.',
      );
    }
    return `offer:${validated.offerHash}`;
  }
  return `api:${command.intent.action}:${command.intent.nonce}`;
}

function assertSameValidatedReviewedMessage(
  expected: ValidatedReviewedMessage,
  actual: ValidatedReviewedMessage,
): void {
  if (
    actual.expectedAddress !== expected.expectedAddress ||
    actual.messageBase64 !== expected.messageBase64 ||
    actual.programId !== expected.programId ||
    actual.expectedClusterGenesisHash !== expected.expectedClusterGenesisHash
  ) {
    throw new ReviewedMessageWorkflowError(
      'MESSAGE_WORKFLOW_TAMPERED',
      'Reviewed message or execution domain changed during signer recovery.',
    );
  }
}

function validatedReviewedMessageFromRecord(
  record: ReviewedMessageWorkflowRecord,
): ValidatedReviewedMessage {
  const domain =
    record.command.type === 'SIGN_REVIEWED_OFFER'
      ? {
          programId: record.command.programId,
          expectedClusterGenesisHash: record.command.expectedClusterGenesisHash,
        }
      : {
          programId: record.command.intent.programId,
          expectedClusterGenesisHash: record.command.intent.clusterGenesisHash,
        };
  return {
    expectedAddress: record.expectedAddress,
    message: base64ToBytes(record.expectedMessageBase64),
    messageBase64: record.expectedMessageBase64,
    ...domain,
  };
}

function trustedSignerResultFromCompletion(
  completion: ReviewedMessageCompletion,
): Extract<TrustedSignerResult, { operation: 'signMessage' }> {
  return {
    operation: 'signMessage',
    address: completion.address,
    signedMessageBase64: completion.signedMessageBase64,
    signatureBase64: completion.signatureBase64,
  };
}

export class ReviewedMessageSigningCoordinator {
  readonly #store: ReviewedMessageWorkflowStore;
  readonly #serial = new WorkflowSerialExecutor();
  readonly #now: () => number;
  readonly #trustedSignerIntegration: ReviewedMessageTrustedSignerIntegration | null;

  constructor(
    store = new ReviewedMessageWorkflowStore(),
    now: () => number = Date.now,
    trustedSignerIntegration: ReviewedMessageTrustedSignerIntegration | null = null,
  ) {
    this.#store = store;
    this.#now = now;
    this.#trustedSignerIntegration = trustedSignerIntegration;
  }

  #requireTrustedSignerIntegration(): ReviewedMessageTrustedSignerIntegration {
    if (this.#trustedSignerIntegration === null) {
      throw new ReviewedMessageWorkflowError(
        'TRUSTED_SIGNER_UNAVAILABLE',
        'Trusted signer handoff is not configured.',
      );
    }
    return this.#trustedSignerIntegration;
  }

  async #assertExactTrustedSignerInput(
    record: ReviewedMessageWorkflowRecord,
    input: ReviewedMessageTrustedSignerCommonInput,
  ): Promise<void> {
    const candidate = await createReviewedMessageWorkflowRecord({
      signingId: input.signingId,
      command: input.command,
      authenticatedDocument: input.authenticatedDocument,
      validated: input.validated,
      expiresAtMs: record.expiresAtMs,
      nowMs: this.#now(),
    });
    if (record.bindingDigest !== candidate.bindingDigest) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_COLLISION',
        'Trusted signer action differs from the exact reviewed message workflow.',
      );
    }
  }

  async #loadOrCreateTrustedSignerWorkflow(
    input: ReviewedMessageTrustedSignerCommonInput,
    requestedAtMs: number,
  ): Promise<Readonly<{ record: ReviewedMessageWorkflowRecord; isNew: boolean }>> {
    const record = await this.#store.get(input.signingId);
    if (record === null) {
      return {
        record: await createReviewedMessageWorkflowRecord({
          ...input,
          nowMs: requestedAtMs,
        }),
        isNew: true,
      };
    }
    await this.#assertExactTrustedSignerInput(record, input);
    return { record, isNew: false };
  }

  /**
   * Provider-time authorization immediately before PROMPT_STARTED. The public
   * correlation must resolve to one durable launch; the complete request and
   * current message semantics are then reconstructed inside the per-signing-ID
   * critical section before live and final browser checks run.
   */
  async authorizeTrustedSignerPromptStart(
    input: AuthorizeReviewedMessageTrustedSignerPromptStartInput,
  ): Promise<void> {
    const located = await this.#store.findExactTrustedSignerLaunch(
      input.requestId,
      input.requestDigestHex,
    );
    return this.#serial.run(located.signingId, async () => {
      const current = await this.#store.findExactTrustedSignerLaunch(
        input.requestId,
        input.requestDigestHex,
      );
      if (current.signingId !== located.signingId) {
        throw new ReviewedMessageWorkflowError(
          'MESSAGE_WORKFLOW_CHANGED',
          'Trusted signer request resolved to a different reviewed message workflow.',
        );
      }
      const correlation = current.trustedSignerHandoff;
      const promptClaim = current.promptClaim;
      const integration = this.#requireTrustedSignerIntegration();
      if (correlation?.phase !== 'launch_attempted' || promptClaim === null) {
        throw new ReviewedMessageWorkflowError(
          'MESSAGE_WORKFLOW_CHANGED',
          'Trusted signer prompt authorization lacks its exact launched reviewed message.',
        );
      }
      if (
        !Number.isSafeInteger(input.providerTimeMs) ||
        input.providerTimeMs < correlation.launchAttemptedAtMs ||
        input.providerTimeMs >= correlation.expiresAtMs ||
        input.providerTimeMs >= promptClaim.walletSession.sessionExpiresAtMs
      ) {
        throw new ReviewedMessageWorkflowError(
          'MESSAGE_WORKFLOW_CHANGED',
          'Trusted signer provider-time clock is outside the exact launched request.',
        );
      }
      await this.#store.assertUnchanged(current);
      const nowUnix = BigInt(Math.floor(this.#now() / 1_000));
      const validated =
        current.command.type === 'SIGN_REVIEWED_OFFER'
          ? await validateReviewedOfferSigningCommand(current.command, nowUnix)
          : await validateReviewedApiIntentSigningCommand(current.command, nowUnix);
      assertSameValidatedReviewedMessage(validatedReviewedMessageFromRecord(current), validated);
      const expectation = messageTrustedSignerExpectation(
        current.command,
        validated,
        current.authenticatedDocument,
      );
      await assertTrustedSignerRequestMatchesWorkflow({
        rawRequest: input.request,
        rawCorrelation: correlation,
        expectation,
        signerOrigin: integration.signerOrigin,
        extensionId: integration.extensionId,
        requestExpiresAtMs: promptClaim.walletSession.sessionExpiresAtMs,
        resourceExpiresAtMs: current.expiresAtMs,
      });
      const walletSession = authenticatedWalletSessionSnapshotFromReference({
        reference: promptClaim.walletSession,
        address: current.expectedAddress,
        binding: reviewedMessageWalletContextBinding(current.command),
        authenticatedDocument: current.authenticatedDocument,
      });
      const context: ReviewedMessageTrustedSignerPromptStartContext = Object.freeze({
        signingId: current.signingId,
        command: current.command,
        authenticatedDocument: walletSession.authenticatedDocument,
        validated,
        walletSession,
        expectedSignerTabId: correlation.expectedSignerTabId,
      });
      await input.assertCurrentWorkflowContext(context);
      await this.#store.assertUnchanged(current);
      await input.claimWalletSessionUse(context);
      await this.#store.assertUnchanged(current);
      await input.assertFinalBrowserContext(context);
      // Keep the outer record locked until the exact capability CAS, durable
      // prompt-start write, post-write deadline check, and a fresh browser
      // proof after persistence have completed.
      await input.commitPromptStarted();
      await input.assertFinalBrowserContext(context);
    });
  }

  async #confirmDurablyConsumed(
    signingId: string,
    correlation: ConsumedPendingAckTrustedSignerOuterCorrelation,
    result: TrustedSignerResult,
  ): Promise<true> {
    const current = await this.#store.get(signingId);
    if (
      current === null ||
      current.trustedSignerHandoff?.phase !== 'consumed_pending_ack' ||
      stableJson(current.trustedSignerHandoff) !== stableJson(correlation) ||
      current.completion === null ||
      result.operation !== 'signMessage' ||
      stableJson(trustedSignerResultFromCompletion(current.completion)) !== stableJson(result)
    ) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Trusted signer completion is not the exact durable authenticated result.',
      );
    }
    await assertWalletMessageSignatureAuthentic({
      expectedMessage: base64ToBytes(current.expectedMessageBase64),
      signedMessageBase64: current.completion.signedMessageBase64,
      signatureBase64: current.completion.signatureBase64,
      expectedSigner: current.expectedAddress,
    });
    return true;
  }

  async #confirmDurablyCancelled(
    signingId: string,
    correlation: CancelledPendingAckTrustedSignerOuterCorrelation,
    cancellation: TrustedSignerCancellation,
  ): Promise<true> {
    const current = await this.#store.get(signingId);
    if (
      current === null ||
      current.trustedSignerHandoff?.phase !== 'cancelled_pending_ack' ||
      stableJson(current.trustedSignerHandoff) !== stableJson(correlation) ||
      current.promptClaim !== null ||
      current.completion !== null ||
      stableJson({
        reason: current.trustedSignerHandoff.reason,
        cancelledAtMs: current.trustedSignerHandoff.cancelledAtMs,
        promptStarted: current.trustedSignerHandoff.promptStarted,
      }) !== stableJson(cancellation)
    ) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Trusted signer cancellation is not the exact durable terminal receipt.',
      );
    }
    return true;
  }

  async #acknowledgeAndRemoveCancelled(
    signingId: string,
    terminal: ReviewedMessageWorkflowRecord,
    expectation: TrustedSignerWorkflowExpectation,
  ): Promise<TrustedSignerCancellation> {
    const correlation = terminal.trustedSignerHandoff;
    if (correlation?.phase !== 'cancelled_pending_ack') {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Reviewed message cancellation lacks its durable terminal receipt.',
      );
    }
    const cancellation: TrustedSignerCancellation = {
      reason: correlation.reason,
      cancelledAtMs: correlation.cancelledAtMs,
      promptStarted: correlation.promptStarted,
    };
    const { controller } = this.#requireTrustedSignerIntegration();
    await controller.acknowledgeDurablyCancelled({
      correlation,
      context: expectation.context,
      operation: expectation.operation,
      cancellation,
      confirmDurablyCancelled: (currentCorrelation, currentCancellation) =>
        this.#confirmDurablyCancelled(signingId, currentCorrelation, currentCancellation),
    });
    const current = await this.#store.get(signingId);
    if (
      current?.trustedSignerHandoff?.phase !== 'cancelled_pending_ack' ||
      stableJson(current.trustedSignerHandoff) !== stableJson(correlation)
    ) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Durable trusted signer cancellation changed before exact abandonment.',
      );
    }
    await this.#store.removeAfterTrustedSignerCancellation(current);
    return cancellation;
  }

  async sign(input: {
    signingId: string;
    command: ReviewedMessageSigningCommand;
    authenticatedDocument: AuthenticatedDocumentBinding;
    validated: ValidatedReviewedMessage;
    expiresAtMs: number;
    walletSession: AuthenticatedWalletSessionPrelaunchSnapshot;
    requestSignature: () => Promise<{
      address: string;
      signedMessageBase64: string;
      signatureBase64: string;
    }>;
    assertExecutionContext: (
      authenticatedDocument: AuthenticatedDocumentBinding,
      phase: 'wallet_prompt' | 'post_wallet',
    ) => Promise<void>;
    assertPostPrompt: () => Promise<ValidatedReviewedMessage>;
  }): Promise<ReviewedMessageCompletion> {
    return this.#serial.run(input.signingId, async () => {
      let record = await this.#store.get(input.signingId);
      const candidate = await createReviewedMessageWorkflowRecord({
        signingId: input.signingId,
        command: input.command,
        authenticatedDocument: input.authenticatedDocument,
        validated: input.validated,
        expiresAtMs: record?.expiresAtMs ?? input.expiresAtMs,
        nowMs: this.#now(),
      });
      if (record === null) {
        await this.#store.create(candidate);
        record = candidate;
      } else if (record.bindingDigest !== candidate.bindingDigest) {
        throw new ReviewedMessageWorkflowError(
          'MESSAGE_WORKFLOW_COLLISION',
          'Signing ID is already bound to different reviewed message bytes or nonce.',
        );
      }
      if (record.trustedSignerHandoff !== null) {
        throw new ReviewedMessageWorkflowError(
          'TRUSTED_SIGNER_RECOVERY_REQUIRED',
          'A trusted signer outcome must be recovered or acknowledged before any new prompt.',
        );
      }
      if (record.completion !== null) return record.completion;
      if (record.promptClaim !== null) {
        throw new ReviewedMessageWorkflowError(
          'INTERRUPTED_MESSAGE_PROMPT',
          'A prior reviewed message prompt was interrupted. Acknowledge it before retrying.',
        );
      }
      const requestedAtMs = this.#now();
      const claimed = await updateReviewedMessageWorkflowRecord(
        record,
        {
          promptClaim: createReviewedMessagePromptPrelaunchClaim({
            record,
            requestId: crypto.randomUUID(),
            requestedAtMs,
            walletSession: input.walletSession,
          }),
        },
        requestedAtMs,
      );
      await this.#store.replace(record, claimed);

      let walletInvocationStarted = false;
      try {
        await this.#store.assertUnchanged(claimed);
        await input.assertExecutionContext(claimed.authenticatedDocument, 'wallet_prompt');
        walletInvocationStarted = true;
        const response = await input.requestSignature();
        await assertWalletMessageSignatureAuthentic({
          expectedMessage: base64ToBytes(claimed.expectedMessageBase64),
          signedMessageBase64: response.signedMessageBase64,
          signatureBase64: response.signatureBase64,
          expectedSigner: claimed.expectedAddress,
        });
        if (response.address !== claimed.expectedAddress) {
          throw new ReviewedMessageWorkflowError(
            'MESSAGE_WORKFLOW_TAMPERED',
            'Trusted wallet returned a different reviewed account.',
          );
        }
        await input.assertExecutionContext(claimed.authenticatedDocument, 'post_wallet');
        const post = await input.assertPostPrompt();
        if (
          post.expectedAddress !== input.validated.expectedAddress ||
          post.messageBase64 !== input.validated.messageBase64 ||
          post.programId !== input.validated.programId ||
          post.expectedClusterGenesisHash !== input.validated.expectedClusterGenesisHash
        ) {
          throw new ReviewedMessageWorkflowError(
            'MESSAGE_WORKFLOW_TAMPERED',
            'Reviewed message or execution domain changed during the wallet prompt.',
          );
        }
        const current = await this.#store.assertUnchanged(claimed);
        const completion: ReviewedMessageCompletion = {
          address: response.address,
          signedMessageBase64: response.signedMessageBase64,
          signatureBase64: response.signatureBase64,
          signatureBase58: encodeBase58(base64ToBytes(response.signatureBase64)),
          completedAtMs: this.#now(),
        };
        const completed = await updateReviewedMessageWorkflowRecord(
          current,
          { promptClaim: null, completion },
          this.#now(),
        );
        await this.#store.replace(current, completed);
        return completion;
      } catch (error) {
        if (!walletInvocationStarted) {
          const current = await this.#store.get(input.signingId);
          if (
            current !== null &&
            current.promptClaim?.requestId === claimed.promptClaim?.requestId &&
            current.completion === null
          ) {
            // No signer invocation occurred, so there is no ambiguous result
            // to retain. Remove the deterministic ID entirely; otherwise an
            // old-document empty record would wedge a fresh explicit review
            // on the reloaded document until TTL expiry.
            await this.#store.remove(current.signingId);
          }
        }
        // Once invocation begins, a thrown transport call, malformed bytes, or
        // post-prompt mismatch is ambiguous with respect to a real wallet
        // prompt. Keep the claim until a distinct explicit acknowledgement.
        throw error;
      }
    });
  }

  async launchTrustedSigner(
    input: LaunchReviewedMessageTrustedSignerInput,
  ): Promise<Readonly<{ status: 'launched' }>> {
    let walletSession: AuthenticatedWalletSessionPrelaunchSnapshot;
    try {
      walletSession = structuredClone(input.walletSession);
    } catch {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_TAMPERED',
        'Authenticated wallet session input could not be captured safely.',
      );
    }
    return this.#serial.run(input.signingId, async () => {
      const { controller, signerOrigin, extensionId } = this.#requireTrustedSignerIntegration();
      const requestedAtMs = this.#now();
      // Validate the immutable snapshot before a never-seen deterministic ID
      // can create an empty persisted record. Reuse this exact timestamp for
      // the durable claim so expiry/rollback cannot wedge that ID in between.
      authenticatedWalletSessionReferenceFromSnapshot({
        session: walletSession,
        expectedAddress: input.command.address,
        binding: reviewedMessageWalletContextBinding(input.command),
        authenticatedDocument: input.authenticatedDocument,
        nowMs: requestedAtMs,
      });
      const loaded = await this.#loadOrCreateTrustedSignerWorkflow(input, requestedAtMs);
      const { record } = loaded;
      if (record.trustedSignerHandoff !== null) {
        throw new ReviewedMessageWorkflowError(
          'TRUSTED_SIGNER_RECOVERY_REQUIRED',
          'Existing trusted signer state must be recovered before any new launch.',
        );
      }
      if (record.completion !== null || record.promptClaim !== null) {
        throw new ReviewedMessageWorkflowError(
          'INTERRUPTED_MESSAGE_PROMPT',
          'Reviewed message workflow is not eligible for a new trusted signer launch.',
        );
      }
      const claimed = await updateReviewedMessageWorkflowRecord(
        record,
        {
          promptClaim: createReviewedMessagePromptPrelaunchClaim({
            record,
            requestId: crypto.randomUUID(),
            requestedAtMs,
            walletSession,
          }),
        },
        requestedAtMs,
      );
      if (loaded.isNew) {
        await this.#store.createPromptClaimed(claimed);
      } else {
        await this.#store.replace(record, claimed);
      }
      const expectation = messageTrustedSignerExpectation(
        claimed.command,
        input.validated,
        claimed.authenticatedDocument,
      );
      let started: Awaited<ReturnType<ReviewedMessageTrustedSignerController['start']>>;
      try {
        started = await controller.start({
          requestId: claimed.promptClaim!.requestId,
          context: expectation.context,
          requestExpiresAtMs: claimed.promptClaim!.walletSession.sessionExpiresAtMs,
          resourceExpiresAtMs: claimed.expiresAtMs,
          operation: expectation.operation,
          persistOuterCorrelation: async (correlation, rawBounds) => {
            const bounds = TrustedSignerLaunchBoundsSchema.parse(rawBounds);
            if (bounds.expiresAtMs !== correlation.expiresAtMs) {
              throw new ReviewedMessageWorkflowError(
                'MESSAGE_WORKFLOW_CHANGED',
                'Trusted signer outer issuance bounds differ from the exact request.',
              );
            }
            const current = await this.#store.assertUnchanged(claimed);
            const writeAtMs = this.#now();
            if (
              writeAtMs < bounds.notBeforeMs ||
              writeAtMs < current.updatedAtMs ||
              writeAtMs >= bounds.expiresAtMs
            ) {
              throw new ReviewedMessageWorkflowError(
                'MESSAGE_WORKFLOW_CHANGED',
                'Trusted signer outer issuance clock is outside the exact launch bounds.',
              );
            }
            const issued = await updateReviewedMessageWorkflowRecord(
              current,
              { trustedSignerHandoff: correlation },
              writeAtMs,
            );
            await this.#store.replace(current, issued);
            const persistedAtMs = this.#now();
            if (
              persistedAtMs < writeAtMs ||
              persistedAtMs < bounds.notBeforeMs ||
              persistedAtMs >= bounds.expiresAtMs
            ) {
              throw new ReviewedMessageWorkflowError(
                'MESSAGE_WORKFLOW_CHANGED',
                'Trusted signer outer issuance expired while persistence completed.',
              );
            }
            return TrustedSignerPersistenceReceiptSchema.parse({ persistedAtMs });
          },
          persistLaunchAttempted: async (correlation, rawBounds) => {
            const bounds = TrustedSignerLaunchBoundsSchema.parse(rawBounds);
            if (bounds.expiresAtMs !== correlation.expiresAtMs) {
              throw new ReviewedMessageWorkflowError(
                'MESSAGE_WORKFLOW_CHANGED',
                'Trusted signer launch-marker bounds differ from the exact request.',
              );
            }
            const current = await this.#store.get(input.signingId);
            if (
              current?.trustedSignerHandoff?.phase !== 'issued' ||
              current.trustedSignerHandoff.requestId !== correlation.requestId
            ) {
              throw new ReviewedMessageWorkflowError(
                'MESSAGE_WORKFLOW_CHANGED',
                'Trusted signer issuance changed before durable launch marking.',
              );
            }
            const writeAtMs = this.#now();
            if (
              writeAtMs < bounds.notBeforeMs ||
              writeAtMs < current.updatedAtMs ||
              writeAtMs >= bounds.expiresAtMs
            ) {
              throw new ReviewedMessageWorkflowError(
                'MESSAGE_WORKFLOW_CHANGED',
                'Trusted signer launch-marker clock is outside the exact launch bounds.',
              );
            }
            const launched = await updateReviewedMessageWorkflowRecord(
              current,
              { trustedSignerHandoff: correlation },
              writeAtMs,
            );
            await this.#store.replace(current, launched);
            const persistedAtMs = this.#now();
            if (
              persistedAtMs < writeAtMs ||
              persistedAtMs < bounds.notBeforeMs ||
              persistedAtMs >= bounds.expiresAtMs
            ) {
              throw new ReviewedMessageWorkflowError(
                'MESSAGE_WORKFLOW_CHANGED',
                'Trusted signer launch marker expired while persistence completed.',
              );
            }
            return TrustedSignerPersistenceReceiptSchema.parse({ persistedAtMs });
          },
          assertBeforeLaunch: async (correlation, request, rawBounds) => {
            const bounds = TrustedSignerLaunchBoundsSchema.parse(rawBounds);
            if (bounds.expiresAtMs !== correlation.expiresAtMs) {
              throw new ReviewedMessageWorkflowError(
                'MESSAGE_WORKFLOW_CHANGED',
                'Trusted signer final authorization bounds differ from the exact request.',
              );
            }
            const current = await this.#store.get(input.signingId);
            if (
              current?.trustedSignerHandoff?.phase !== 'launch_attempted' ||
              current.promptClaim === null ||
              stableJson(current.trustedSignerHandoff) !== stableJson(correlation)
            ) {
              throw new ReviewedMessageWorkflowError(
                'MESSAGE_WORKFLOW_CHANGED',
                'Trusted signer launch marker changed before navigation.',
              );
            }
            await this.#assertExactTrustedSignerInput(current, input);
            const currentExpectation = messageTrustedSignerExpectation(
              current.command,
              input.validated,
              current.authenticatedDocument,
            );
            await assertTrustedSignerRequestMatchesWorkflow({
              rawRequest: request,
              rawCorrelation: current.trustedSignerHandoff,
              expectation: currentExpectation,
              signerOrigin,
              extensionId,
              requestExpiresAtMs: current.promptClaim.walletSession.sessionExpiresAtMs,
              resourceExpiresAtMs: current.expiresAtMs,
            });
            // These are deliberately the final two awaited checks before the
            // controller's synchronous clock check and tabs.update call.
            await input.assertLaunchContext(current.authenticatedDocument);
            await this.#store.assertUnchanged(current);
            const authorizedAtMs = this.#now();
            if (
              authorizedAtMs < bounds.notBeforeMs ||
              authorizedAtMs < current.updatedAtMs ||
              authorizedAtMs >= bounds.expiresAtMs
            ) {
              throw new ReviewedMessageWorkflowError(
                'MESSAGE_WORKFLOW_CHANGED',
                'Trusted signer final authorization clock is outside the exact launch bounds.',
              );
            }
            return TrustedSignerLaunchAuthorizationReceiptSchema.parse({ authorizedAtMs });
          },
        });
      } catch (error) {
        const current = await this.#store.get(input.signingId);
        if (
          current !== null &&
          current.promptClaim?.requestId === claimed.promptClaim?.requestId &&
          current.completion === null
        ) {
          if (current.trustedSignerHandoff === null) {
            await this.#store.remove(current.signingId);
          } else if (current.trustedSignerHandoff.phase === 'issued') {
            await this.#store.removeAfterTrustedSignerAbandonment(current);
          }
          // launch_attempted is ambiguous even when tabs.update throws. It is
          // retained for exact pull recovery or explicit proved abandonment.
        }
        throw error;
      }
      const current = await this.#store.get(input.signingId);
      if (
        current?.trustedSignerHandoff?.phase !== 'launch_attempted' ||
        stableJson(current.trustedSignerHandoff) !== stableJson(started.correlation)
      ) {
        throw new ReviewedMessageWorkflowError(
          'MESSAGE_WORKFLOW_CHANGED',
          'Trusted signer navigation returned without its exact durable launch marker.',
        );
      }
      return { status: 'launched' };
    });
  }

  async recoverTrustedSigner(
    input: RecoverReviewedMessageTrustedSignerInput,
  ): Promise<ReviewedMessageTrustedSignerRecovery> {
    return this.#serial.run(input.signingId, async () => {
      const { controller } = this.#requireTrustedSignerIntegration();
      let record = await this.#store.get(input.signingId);
      if (record === null) {
        throw new ReviewedMessageWorkflowError(
          'MESSAGE_WORKFLOW_COLLISION',
          'Trusted signer reviewed message workflow does not exist.',
        );
      }
      await this.#assertExactTrustedSignerInput(record, input);
      const handoff = record.trustedSignerHandoff;
      if (handoff === null) {
        if (record.completion !== null) {
          return { status: 'completed', completion: record.completion };
        }
        throw new ReviewedMessageWorkflowError(
          'TRUSTED_SIGNER_RECOVERY_REQUIRED',
          'Reviewed message workflow has no trusted signer outcome to recover.',
        );
      }
      if (handoff.phase === 'issued') {
        throw new ReviewedMessageWorkflowError(
          'TRUSTED_SIGNER_RECOVERY_REQUIRED',
          'Unlaunched trusted signer issuance requires explicit abandonment.',
        );
      }

      await input.assertRecoveryContext(record.authenticatedDocument);
      assertSameValidatedReviewedMessage(input.validated, await input.assertPostPrompt());
      record = await this.#store.assertUnchanged(record);
      const expectation = messageTrustedSignerExpectation(
        record.command,
        input.validated,
        record.authenticatedDocument,
      );

      let terminal = record;
      if (handoff.phase === 'launch_attempted') {
        const outcome = await controller.recoverOutcome({
          correlation: handoff,
          context: expectation.context,
          operation: expectation.operation,
        });
        const current = await this.#store.assertUnchanged(record);
        if (stableJson(outcome.correlation) !== stableJson(handoff)) {
          throw new ReviewedMessageWorkflowError(
            'MESSAGE_WORKFLOW_CHANGED',
            'Recovered trusted signer outcome differs from its durable launch marker.',
          );
        }
        if (outcome.status === 'completed') {
          if (outcome.result.operation !== 'signMessage') {
            throw new ReviewedMessageWorkflowError(
              'MESSAGE_WORKFLOW_TAMPERED',
              'Trusted signer returned the wrong operation.',
            );
          }
          await assertWalletMessageSignatureAuthentic({
            expectedMessage: base64ToBytes(current.expectedMessageBase64),
            signedMessageBase64: outcome.result.signedMessageBase64,
            signatureBase64: outcome.result.signatureBase64,
            expectedSigner: current.expectedAddress,
          });
          if (outcome.result.address !== current.expectedAddress) {
            throw new ReviewedMessageWorkflowError(
              'MESSAGE_WORKFLOW_TAMPERED',
              'Trusted signer returned a different reviewed account.',
            );
          }
          const completion: ReviewedMessageCompletion = {
            address: outcome.result.address,
            signedMessageBase64: outcome.result.signedMessageBase64,
            signatureBase64: outcome.result.signatureBase64,
            signatureBase58: encodeBase58(base64ToBytes(outcome.result.signatureBase64)),
            completedAtMs: this.#now(),
          };
          terminal = await updateReviewedMessageWorkflowRecord(
            current,
            {
              promptClaim: null,
              completion,
              trustedSignerHandoff: markTrustedSignerConsumedPendingAck(
                handoff,
                completion.completedAtMs,
              ),
            },
            completion.completedAtMs,
          );
        } else {
          terminal = await updateReviewedMessageWorkflowRecord(
            current,
            {
              promptClaim: null,
              trustedSignerHandoff: markTrustedSignerCancelledPendingAck(
                handoff,
                outcome.cancellation,
              ),
            },
            outcome.cancellation.cancelledAtMs,
          );
        }
        await this.#store.replace(current, terminal);
      }

      if (
        terminal.trustedSignerHandoff?.phase === 'consumed_pending_ack' &&
        terminal.completion !== null
      ) {
        const correlation = terminal.trustedSignerHandoff;
        const result = trustedSignerResultFromCompletion(terminal.completion);
        await controller.acknowledgeDurablyConsumed({
          correlation,
          context: expectation.context,
          operation: expectation.operation,
          expectedResult: result,
          confirmDurablyConsumed: (currentCorrelation, currentResult) =>
            this.#confirmDurablyConsumed(input.signingId, currentCorrelation, currentResult),
        });
        const current = await this.#store.get(input.signingId);
        if (
          current?.trustedSignerHandoff?.phase !== 'consumed_pending_ack' ||
          stableJson(current.trustedSignerHandoff) !== stableJson(correlation) ||
          current.completion === null
        ) {
          throw new ReviewedMessageWorkflowError(
            'MESSAGE_WORKFLOW_CHANGED',
            'Durable trusted signer completion changed before ACK cleanup.',
          );
        }
        const acknowledged = await updateReviewedMessageWorkflowRecord(
          current,
          { trustedSignerHandoff: null },
          this.#now(),
        );
        await this.#store.replace(current, acknowledged);
        return { status: 'completed', completion: acknowledged.completion! };
      }

      if (terminal.trustedSignerHandoff?.phase === 'cancelled_pending_ack') {
        const cancellation = await this.#acknowledgeAndRemoveCancelled(
          input.signingId,
          terminal,
          expectation,
        );
        return { status: 'cancelled', cancellation };
      }

      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Trusted signer recovery did not produce an authenticated terminal receipt.',
      );
    });
  }

  async abandonTrustedSigner(
    input: RecoverReviewedMessageTrustedSignerInput,
  ): Promise<ReviewedMessageTrustedSignerAbandonment> {
    return this.#serial.run(input.signingId, async () => {
      const { controller } = this.#requireTrustedSignerIntegration();
      let record = await this.#store.get(input.signingId);
      if (record === null || record.trustedSignerHandoff === null) {
        throw new ReviewedMessageWorkflowError(
          'TRUSTED_SIGNER_RECOVERY_REQUIRED',
          'Reviewed message workflow has no trusted signer handoff to abandon.',
        );
      }
      await this.#assertExactTrustedSignerInput(record, input);
      await input.assertRecoveryContext(record.authenticatedDocument);
      assertSameValidatedReviewedMessage(input.validated, await input.assertPostPrompt());
      record = await this.#store.assertUnchanged(record);
      const expectation = messageTrustedSignerExpectation(
        record.command,
        input.validated,
        record.authenticatedDocument,
      );
      const handoff = record.trustedSignerHandoff;

      if (handoff?.phase === 'consumed_pending_ack') {
        throw new ReviewedMessageWorkflowError(
          'TRUSTED_SIGNER_RECOVERY_REQUIRED',
          'Completed trusted signer result must be recovered and ACKed, not abandoned.',
        );
      }
      if (handoff?.phase === 'cancelled_pending_ack') {
        const cancellation = await this.#acknowledgeAndRemoveCancelled(
          input.signingId,
          record,
          expectation,
        );
        return { status: 'cancelled', cancellation };
      }
      if (handoff?.phase === 'issued') {
        await this.#store.removeAfterTrustedSignerAbandonment(record);
        return { status: 'abandoned' };
      }
      if (handoff?.phase !== 'launch_attempted') {
        throw new ReviewedMessageWorkflowError(
          'MESSAGE_WORKFLOW_CHANGED',
          'Trusted signer handoff cannot be explicitly abandoned from this phase.',
        );
      }

      try {
        const outcome = await controller.recoverOutcome({
          correlation: handoff,
          context: expectation.context,
          operation: expectation.operation,
        });
        const current = await this.#store.assertUnchanged(record);
        if (stableJson(outcome.correlation) !== stableJson(handoff)) {
          throw new ReviewedMessageWorkflowError(
            'MESSAGE_WORKFLOW_CHANGED',
            'Trusted signer terminal outcome differs from its exact launch marker.',
          );
        }
        if (outcome.status === 'completed') {
          throw new ReviewedMessageWorkflowError(
            'TRUSTED_SIGNER_RECOVERY_REQUIRED',
            'Completed trusted signer result must be recovered and ACKed, not abandoned.',
          );
        }
        const terminal = await updateReviewedMessageWorkflowRecord(
          current,
          {
            promptClaim: null,
            trustedSignerHandoff: markTrustedSignerCancelledPendingAck(
              handoff,
              outcome.cancellation,
            ),
          },
          outcome.cancellation.cancelledAtMs,
        );
        await this.#store.replace(current, terminal);
        const cancellation = await this.#acknowledgeAndRemoveCancelled(
          input.signingId,
          terminal,
          expectation,
        );
        return { status: 'cancelled', cancellation };
      } catch (error) {
        if (!(error instanceof TrustedSignerTerminalOutcomeUnavailableError)) throw error;
        const current = await this.#store.assertUnchanged(record);
        if (current.trustedSignerHandoff?.phase !== 'launch_attempted') {
          throw new ReviewedMessageWorkflowError(
            'MESSAGE_WORKFLOW_CHANGED',
            'Trusted signer launch changed before explicit abandonment.',
          );
        }
        await this.#store.removeAfterTrustedSignerAbandonment(current);
        return { status: 'abandoned' };
      }
    });
  }

  async acknowledgeInterrupted(input: {
    signingId: string;
    command: ReviewedMessageSigningCommand;
    validated: ValidatedReviewedMessage;
    expiresAtMs: number;
  }): Promise<ReviewedMessageWorkflowRecord> {
    return this.#serial.run(input.signingId, async () => {
      const record = await this.#store.get(input.signingId);
      if (record === null) {
        throw new ReviewedMessageWorkflowError(
          'MESSAGE_WORKFLOW_COLLISION',
          'Interrupted reviewed message workflow does not exist.',
        );
      }
      const expected = await createReviewedMessageWorkflowRecord({
        ...input,
        authenticatedDocument: record.authenticatedDocument,
        expiresAtMs: record.expiresAtMs,
        nowMs: this.#now(),
      });
      if (record.bindingDigest !== expected.bindingDigest) {
        throw new ReviewedMessageWorkflowError(
          'MESSAGE_WORKFLOW_COLLISION',
          'Interrupted prompt does not match this exact reviewed message.',
        );
      }
      if (record.promptClaim === null || record.completion !== null) {
        throw new ReviewedMessageWorkflowError(
          'MESSAGE_WORKFLOW_CHANGED',
          'Reviewed message workflow has no interrupted prompt to acknowledge.',
        );
      }
      if (record.trustedSignerHandoff !== null) {
        throw new ReviewedMessageWorkflowError(
          'MESSAGE_WORKFLOW_CHANGED',
          'Trusted signer recovery must finish before interrupted prompt acknowledgement.',
        );
      }
      const cleared = await updateReviewedMessageWorkflowRecord(
        record,
        { promptClaim: null },
        this.#now(),
      );
      // Signing IDs are deterministic. A same-route reload must never reuse
      // the old document binding, so explicit acknowledgement abandons this
      // ambiguous record. A later click creates a fresh record bound to the
      // newly authenticated document epoch.
      await this.#store.remove(record.signingId);
      return cleared;
    });
  }
}
