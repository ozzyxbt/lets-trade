import { base64ToBytes, bytesToHex, encodeBase58, sha256 } from '@desk/domain';
import {
  digestTransactionBytes,
  parseAddressLookupTableLifecycleState,
  parseTransactionOrchestrationState,
  SolanaClientError,
  type AddressLookupTableLifecycleState,
  type TransactionOperationKind,
  type TransactionOrchestrationState,
} from '@desk/solana-client';
import { Transaction, VersionedTransaction } from '@solana/web3.js';
import { z } from 'zod';

import {
  ReviewedTransactionCommandSchema,
  type ReviewedTransactionCommand,
} from '../bridge/reviewed-signing';
import {
  AuthenticatedDocumentBindingSchema,
  type AuthenticatedDocumentBinding,
} from '../bridge/authenticated-document';
import {
  authenticatedWalletSessionReferenceFromSnapshot,
  authenticatedWalletSessionSnapshotFromReference,
  AuthenticatedWalletSessionReferenceSchema,
} from '../bridge/authenticated-wallet-session-reference';
import type { AuthenticatedWalletSessionPrelaunchSnapshot } from '../bridge/authenticated-wallet-session';
import {
  TrustedSignerOuterCorrelationSchema,
  type TrustedSignerOuterCorrelation,
} from '../bridge/trusted-signer-handoff';
import { WalletContextBindingSchema, type WalletContextBinding } from '../bridge/wallet-session';

export const TRANSACTION_WORKFLOW_RECORD_VERSION = 4 as const;
export const MAX_TRANSACTION_WORKFLOW_TTL_MS = 24 * 60 * 60_000;
export const MAX_TRANSACTION_WORKFLOW_RECOVERY_MS = 24 * 60 * 60_000;
export const TERMINAL_TRANSACTION_WORKFLOW_RETENTION_MS = 24 * 60 * 60_000;
const STORAGE_PREFIX = 'desk:transaction-workflow:v4:';
const STORAGE_FAMILY_PREFIX = 'desk:transaction-workflow:';

const WorkflowIdSchema = z
  .string()
  .min(1)
  .max(128)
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
  }, 'Expected non-empty bounded base64');

const WalletPromptClaimSchema = z
  .object({
    phase: z.literal('prelaunch'),
    generation: NonnegativeSafeIntegerSchema,
    requestId: z.string().uuid(),
    requestedAtMs: NonnegativeSafeIntegerSchema,
    walletSession: AuthenticatedWalletSessionReferenceSchema,
  })
  .strict();

const SendClaimSchema = z
  .object({
    generation: z.number().int().nonnegative(),
    signedTransactionDigest: HexDigestSchema,
    signature: z.string().min(32).max(128),
    requestedAtMs: z.number().int().nonnegative(),
  })
  .strict();

const RawWorkflowRecordSchema = z
  .object({
    version: z.literal(TRANSACTION_WORKFLOW_RECORD_VERSION),
    workflowId: WorkflowIdSchema,
    revision: z.number().int().nonnegative(),
    bindingDigest: HexDigestSchema,
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().positive(),
    authenticatedDocument: AuthenticatedDocumentBindingSchema,
    reviewedTransaction: z.unknown(),
    orchestration: z.unknown(),
    signedTransactionBase64: Base64Schema.nullable(),
    walletPromptClaim: WalletPromptClaimSchema.nullable(),
    walletPromptClaimBindingDigest: HexDigestSchema.nullable(),
    trustedSignerHandoff: TrustedSignerOuterCorrelationSchema.nullable(),
    trustedSignerHandoffBindingDigest: HexDigestSchema.nullable(),
    sendClaim: SendClaimSchema.nullable(),
    altLifecycleState: z.unknown().nullable(),
  })
  .strict();

export type WalletPromptClaim = z.infer<typeof WalletPromptClaimSchema>;
export type SendClaim = z.infer<typeof SendClaimSchema>;

export type TransactionWorkflowRecord = Readonly<{
  version: typeof TRANSACTION_WORKFLOW_RECORD_VERSION;
  workflowId: string;
  revision: number;
  bindingDigest: string;
  createdAtMs: number;
  updatedAtMs: number;
  expiresAtMs: number;
  authenticatedDocument: AuthenticatedDocumentBinding;
  reviewedTransaction: ReviewedTransactionCommand;
  orchestration: TransactionOrchestrationState;
  signedTransactionBase64: string | null;
  walletPromptClaim: WalletPromptClaim | null;
  walletPromptClaimBindingDigest: string | null;
  trustedSignerHandoff: TrustedSignerOuterCorrelation | null;
  trustedSignerHandoffBindingDigest: string | null;
  sendClaim: SendClaim | null;
  altLifecycleState: AddressLookupTableLifecycleState | null;
}>;

export interface TransactionWorkflowStorage {
  get(key: string): Promise<Record<string, unknown>>;
  getAll?(): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

export function transactionOperationForAction(
  action: ReviewedTransactionCommand['review']['action'],
): TransactionOperationKind {
  switch (action) {
    case 'create_prep':
      return 'create';
    case 'atomic_fill':
      return 'accept';
    case 'cancel':
      return 'cancel';
    case 'alt_lifecycle':
      return 'alt';
  }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
    .join(',')}}`;
}

async function digestStableJson(value: unknown): Promise<string> {
  return bytesToHex(await sha256(new TextEncoder().encode(stableJson(value))));
}

async function computeBindingDigest(input: {
  workflowId: string;
  reviewedTransaction: ReviewedTransactionCommand;
  authenticatedDocument: AuthenticatedDocumentBinding;
  unsignedTransactionDigest: string;
  expiresAtMs: number;
}): Promise<string> {
  return digestStableJson([
    TRANSACTION_WORKFLOW_RECORD_VERSION,
    input.workflowId,
    input.authenticatedDocument,
    input.reviewedTransaction,
    input.unsignedTransactionDigest,
    input.expiresAtMs,
  ]);
}

async function computeTrustedSignerHandoffBindingDigest(
  workflowBindingDigest: string,
  handoff: TrustedSignerOuterCorrelation,
): Promise<string> {
  return digestStableJson([
    'desk:transaction-trusted-signer-handoff:v1',
    workflowBindingDigest,
    handoff,
  ]);
}

async function computeWalletPromptClaimBindingDigest(
  workflowBindingDigest: string,
  claim: WalletPromptClaim,
): Promise<string> {
  return digestStableJson([
    'desk:transaction-wallet-prompt-claim:v2',
    workflowBindingDigest,
    claim,
  ]);
}

function transactionWalletBinding(command: ReviewedTransactionCommand): WalletContextBinding {
  return WalletContextBindingSchema.parse({
    tabId: command.tabId,
    origin: command.origin,
    routeKey: command.routeKey,
    targetMint: command.targetMint,
    chain: command.chain,
  });
}

function reconstructTransactionWalletSession(input: {
  claim: WalletPromptClaim;
  reviewedTransaction: ReviewedTransactionCommand;
  authenticatedDocument: AuthenticatedDocumentBinding;
}): AuthenticatedWalletSessionPrelaunchSnapshot {
  try {
    return authenticatedWalletSessionSnapshotFromReference({
      reference: input.claim.walletSession,
      address: input.reviewedTransaction.address,
      binding: transactionWalletBinding(input.reviewedTransaction),
      authenticatedDocument: input.authenticatedDocument,
    });
  } catch (cause) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Authenticated wallet session reference differs from the transaction workflow.',
      cause,
    );
  }
}

export function createTransactionWalletPromptPrelaunchClaim(input: {
  record: TransactionWorkflowRecord;
  requestId: string;
  requestedAtMs: number;
  walletSession: AuthenticatedWalletSessionPrelaunchSnapshot;
}): WalletPromptClaim {
  try {
    return WalletPromptClaimSchema.parse({
      phase: 'prelaunch',
      generation: input.record.orchestration.generation,
      requestId: input.requestId,
      requestedAtMs: input.requestedAtMs,
      walletSession: authenticatedWalletSessionReferenceFromSnapshot({
        session: input.walletSession,
        expectedAddress: input.record.reviewedTransaction.address,
        binding: transactionWalletBinding(input.record.reviewedTransaction),
        authenticatedDocument: input.record.authenticatedDocument,
        nowMs: input.requestedAtMs,
      }),
    });
  } catch (cause) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'A current exact-bound authenticated wallet session is required before prompting.',
      cause,
    );
  }
}

export async function bindTransactionTrustedSignerHandoff(input: {
  record: TransactionWorkflowRecord;
  handoff: TrustedSignerOuterCorrelation | null;
}): Promise<
  Pick<TransactionWorkflowRecord, 'trustedSignerHandoff' | 'trustedSignerHandoffBindingDigest'>
> {
  const handoff =
    input.handoff === null ? null : TrustedSignerOuterCorrelationSchema.parse(input.handoff);
  return {
    trustedSignerHandoff: handoff,
    trustedSignerHandoffBindingDigest:
      handoff === null
        ? null
        : await computeTrustedSignerHandoffBindingDigest(input.record.bindingDigest, handoff),
  };
}

export function extractReviewedTransactionSignature(
  bytes: Uint8Array,
  command: ReviewedTransactionCommand,
): string {
  if (command.transactionKind === 'versioned') {
    const transaction = VersionedTransaction.deserialize(bytes);
    const signerIndex = transaction.message.staticAccountKeys
      .slice(0, transaction.message.header.numRequiredSignatures)
      .findIndex((key) => key.toBase58() === command.address);
    const signature = transaction.signatures[signerIndex];
    if (signerIndex < 0 || !signature || signature.every((byte) => byte === 0)) {
      throw new SolanaClientError(
        'INVALID_SIGNATURE',
        'Persisted signed transaction lacks the reviewed signer signature.',
      );
    }
    return encodeBase58(signature);
  }
  const transaction = Transaction.from(bytes);
  const signature = transaction.signatures.find(
    (candidate) => candidate.publicKey.toBase58() === command.address,
  )?.signature;
  if (!signature) {
    throw new SolanaClientError(
      'INVALID_SIGNATURE',
      'Persisted signed transaction lacks the reviewed signer signature.',
    );
  }
  return encodeBase58(signature);
}

function assertTimeBounds(
  record: Pick<
    TransactionWorkflowRecord,
    | 'createdAtMs'
    | 'updatedAtMs'
    | 'expiresAtMs'
    | 'orchestration'
    | 'signedTransactionBase64'
    | 'sendClaim'
  >,
  nowMs: number,
): void {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Workflow clock is invalid.');
  }
  if (
    record.createdAtMs > record.updatedAtMs ||
    record.expiresAtMs < record.createdAtMs ||
    record.expiresAtMs - record.createdAtMs > MAX_TRANSACTION_WORKFLOW_TTL_MS
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Workflow TTL metadata is invalid.');
  }
  const terminal = ['finalized', 'failed', 'needs_rebuild'].includes(record.orchestration.phase);
  const exactPostSendRecovery =
    record.signedTransactionBase64 !== null &&
    (record.sendClaim !== null ||
      record.orchestration.phase === 'confirming' ||
      record.orchestration.sendAttempts > 0);
  const recoveryOnly = terminal || exactPostSendRecovery;
  if (
    record.updatedAtMs > record.expiresAtMs &&
    (!recoveryOnly ||
      record.updatedAtMs - record.createdAtMs >= MAX_TRANSACTION_WORKFLOW_RECOVERY_MS)
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Workflow recovery TTL metadata is invalid.');
  }
  if (nowMs >= record.expiresAtMs && !recoveryOnly) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Transaction workflow expired.');
  }
  if (recoveryOnly && nowMs - record.createdAtMs >= MAX_TRANSACTION_WORKFLOW_RECOVERY_MS) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Transaction workflow recovery expired.');
  }
  if (record.createdAtMs > nowMs + 60_000) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Workflow creation time is in the future.');
  }
}

/** Strictly authenticates every persisted field before it can drive a side effect. */
export async function parseTransactionWorkflowRecord(
  raw: unknown,
  nowMs = Date.now(),
): Promise<TransactionWorkflowRecord> {
  const parsed = RawWorkflowRecordSchema.parse(raw);
  const reviewedTransaction = ReviewedTransactionCommandSchema.parse(parsed.reviewedTransaction);
  const orchestration = parseTransactionOrchestrationState(parsed.orchestration);
  const record: TransactionWorkflowRecord = {
    ...parsed,
    reviewedTransaction,
    orchestration,
    altLifecycleState:
      parsed.altLifecycleState === null
        ? null
        : parseAddressLookupTableLifecycleState(parsed.altLifecycleState),
  };
  assertTimeBounds(record, nowMs);

  if (
    record.workflowId !== orchestration.operationId ||
    orchestration.operation !== transactionOperationForAction(reviewedTransaction.review.action) ||
    orchestration.recentBlockhash !== reviewedTransaction.review.recentBlockhash
  ) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Persisted workflow identity differs from the reviewed transaction.',
    );
  }
  const unsignedDigest = await digestTransactionBytes(
    base64ToBytes(reviewedTransaction.transactionBase64),
  );
  if (unsignedDigest !== orchestration.unsignedTransactionDigest) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Persisted unsigned transaction digest does not match its bytes.',
    );
  }
  const bindingDigest = await computeBindingDigest({
    workflowId: record.workflowId,
    authenticatedDocument: record.authenticatedDocument,
    reviewedTransaction,
    unsignedTransactionDigest: unsignedDigest,
    expiresAtMs: record.expiresAtMs,
  });
  if (bindingDigest !== record.bindingDigest) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Persisted workflow binding was tampered.');
  }

  if (record.signedTransactionBase64 === null) {
    if (orchestration.signedTransactionDigest !== null || orchestration.signature !== null) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Persisted signed workflow state is missing authenticated signed bytes.',
      );
    }
  } else {
    const signedBytes = base64ToBytes(record.signedTransactionBase64);
    const signedDigest = await digestTransactionBytes(signedBytes);
    const signature = extractReviewedTransactionSignature(signedBytes, reviewedTransaction);
    if (
      signedDigest !== orchestration.signedTransactionDigest ||
      signature !== orchestration.signature
    ) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Persisted signed bytes, digest, or signature differ.',
      );
    }
  }

  if (
    record.walletPromptClaim !== null &&
    (record.walletPromptClaim.generation !== orchestration.generation ||
      orchestration.phase !== 'awaiting_signature' ||
      record.signedTransactionBase64 !== null ||
      record.walletPromptClaim.requestedAtMs < record.createdAtMs ||
      record.walletPromptClaim.requestedAtMs > record.updatedAtMs)
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Persisted wallet prompt claim is invalid.');
  }
  if (record.walletPromptClaim !== null) {
    const walletSession = reconstructTransactionWalletSession({
      claim: record.walletPromptClaim,
      reviewedTransaction,
      authenticatedDocument: record.authenticatedDocument,
    });
    if (
      record.walletPromptClaim.requestedAtMs < walletSession.prelaunchVerifiedAtMs ||
      record.walletPromptClaim.requestedAtMs >= walletSession.sessionExpiresAtMs
    ) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Persisted wallet prompt claim was created outside its verified session lifetime.',
      );
    }
  }
  if (
    (record.walletPromptClaim === null) !== (record.walletPromptClaimBindingDigest === null) ||
    (record.walletPromptClaim !== null &&
      record.walletPromptClaimBindingDigest !==
        (await computeWalletPromptClaimBindingDigest(
          record.bindingDigest,
          record.walletPromptClaim,
        )))
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Persisted wallet prompt binding was tampered.');
  }
  if (
    (record.trustedSignerHandoff === null) !==
    (record.trustedSignerHandoffBindingDigest === null)
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Trusted signer handoff binding is incomplete.');
  }
  if (record.trustedSignerHandoff !== null) {
    const handoff = record.trustedSignerHandoff;
    const expectedHandoffBinding = await computeTrustedSignerHandoffBindingDigest(
      record.bindingDigest,
      handoff,
    );
    if (
      expectedHandoffBinding !== record.trustedSignerHandoffBindingDigest ||
      handoff.operation !== 'signTransaction' ||
      handoff.expectedAddress !== reviewedTransaction.address ||
      handoff.payloadDigestHex !== orchestration.unsignedTransactionDigest ||
      handoff.issuedAtMs > record.updatedAtMs ||
      (record.walletPromptClaim !== null &&
        (handoff.issuedAtMs < record.walletPromptClaim.walletSession.prelaunchVerifiedAtMs ||
          handoff.issuedAtMs >= record.walletPromptClaim.walletSession.sessionExpiresAtMs ||
          handoff.expiresAtMs > record.walletPromptClaim.walletSession.sessionExpiresAtMs)) ||
      (handoff.phase !== 'issued' && handoff.launchAttemptedAtMs > record.updatedAtMs) ||
      (handoff.phase === 'launch_attempted' &&
        record.walletPromptClaim !== null &&
        handoff.launchAttemptedAtMs >= record.walletPromptClaim.walletSession.sessionExpiresAtMs) ||
      (handoff.phase === 'consumed_pending_ack' && handoff.consumedAtMs > record.updatedAtMs) ||
      (handoff.phase === 'cancelled_pending_ack' && handoff.cancelledAtMs > record.updatedAtMs) ||
      handoff.recoveryExpiresAtMs > record.expiresAtMs ||
      nowMs >= handoff.recoveryExpiresAtMs
    ) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Persisted trusted signer handoff is invalid.',
      );
    }
    if (handoff.phase === 'consumed_pending_ack') {
      if (record.walletPromptClaim !== null || record.signedTransactionBase64 === null) {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Consumed trusted signer handoff lacks an atomic persisted signed result.',
        );
      }
    } else if (handoff.phase === 'cancelled_pending_ack') {
      if (record.walletPromptClaim !== null || record.signedTransactionBase64 !== null) {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Cancelled trusted signer handoff must atomically abandon its prompt claim.',
        );
      }
    } else if (
      record.walletPromptClaim === null ||
      record.walletPromptClaim.requestId !== handoff.requestId ||
      handoff.issuedAtMs < record.walletPromptClaim.requestedAtMs ||
      record.signedTransactionBase64 !== null
    ) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Live trusted signer handoff lacks its exact prelaunch prompt claim.',
      );
    }
  }
  if (
    record.sendClaim !== null &&
    (orchestration.phase !== 'awaiting_send' ||
      record.sendClaim.generation !== orchestration.generation ||
      record.sendClaim.signedTransactionDigest !== orchestration.signedTransactionDigest ||
      record.sendClaim.signature !== orchestration.signature)
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Persisted send claim is invalid.');
  }
  if (record.walletPromptClaim !== null && record.sendClaim !== null) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Workflow has competing side-effect claims.');
  }

  if (reviewedTransaction.review.action === 'alt_lifecycle') {
    if (
      record.altLifecycleState === null ||
      JSON.stringify(record.altLifecycleState.plan) !==
        JSON.stringify(reviewedTransaction.review.plan)
    ) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        'ALT workflow lifecycle state differs from the reviewed deterministic plan.',
      );
    }
  } else if (record.altLifecycleState !== null) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Non-ALT workflow cannot carry lookup-table lifecycle state.',
    );
  }
  return record;
}

export async function createTransactionWorkflowRecord(input: {
  workflowId: string;
  reviewedTransaction: ReviewedTransactionCommand;
  authenticatedDocument: AuthenticatedDocumentBinding;
  orchestration: TransactionOrchestrationState;
  expiresAtMs: number;
  altLifecycleState?: AddressLookupTableLifecycleState;
  nowMs?: number;
}): Promise<TransactionWorkflowRecord> {
  const nowMs = input.nowMs ?? Date.now();
  WorkflowIdSchema.parse(input.workflowId);
  const reviewedTransaction = ReviewedTransactionCommandSchema.parse(input.reviewedTransaction);
  const authenticatedDocument = AuthenticatedDocumentBindingSchema.parse(
    input.authenticatedDocument,
  );
  const orchestration = parseTransactionOrchestrationState(input.orchestration);
  const bindingDigest = await computeBindingDigest({
    workflowId: input.workflowId,
    authenticatedDocument,
    reviewedTransaction,
    unsignedTransactionDigest: orchestration.unsignedTransactionDigest,
    expiresAtMs: input.expiresAtMs,
  });
  return parseTransactionWorkflowRecord(
    {
      version: TRANSACTION_WORKFLOW_RECORD_VERSION,
      workflowId: input.workflowId,
      revision: 0,
      bindingDigest,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      expiresAtMs: input.expiresAtMs,
      authenticatedDocument,
      reviewedTransaction,
      orchestration,
      signedTransactionBase64: null,
      walletPromptClaim: null,
      walletPromptClaimBindingDigest: null,
      trustedSignerHandoff: null,
      trustedSignerHandoffBindingDigest: null,
      sendClaim: null,
      altLifecycleState: input.altLifecycleState ?? null,
    },
    nowMs,
  );
}

export async function updateTransactionWorkflowRecord(
  current: TransactionWorkflowRecord,
  changes: Partial<
    Pick<
      TransactionWorkflowRecord,
      'orchestration' | 'signedTransactionBase64' | 'sendClaim' | 'altLifecycleState'
    >
  > & {
    walletPromptClaim?: WalletPromptClaim | null;
    trustedSignerHandoff?: TrustedSignerOuterCorrelation | null;
  },
  nowMs = Date.now(),
): Promise<TransactionWorkflowRecord> {
  if (!Number.isSafeInteger(nowMs) || nowMs < current.updatedAtMs) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Transaction workflow clock moved backwards before update.',
    );
  }
  const { walletPromptClaim, trustedSignerHandoff, ...otherChanges } = changes;
  const normalizedPromptClaim =
    walletPromptClaim === undefined
      ? current.walletPromptClaim
      : walletPromptClaim === null
        ? null
        : WalletPromptClaimSchema.parse(walletPromptClaim);
  const walletPromptClaimBindingDigest =
    normalizedPromptClaim === null
      ? null
      : await computeWalletPromptClaimBindingDigest(current.bindingDigest, normalizedPromptClaim);
  const handoffChanges =
    trustedSignerHandoff === undefined
      ? {
          trustedSignerHandoff: current.trustedSignerHandoff,
          trustedSignerHandoffBindingDigest: current.trustedSignerHandoffBindingDigest,
        }
      : await bindTransactionTrustedSignerHandoff({
          record: current,
          handoff: trustedSignerHandoff,
        });
  return parseTransactionWorkflowRecord(
    {
      ...current,
      ...otherChanges,
      walletPromptClaim: normalizedPromptClaim,
      walletPromptClaimBindingDigest,
      ...handoffChanges,
      revision: current.revision + 1,
      updatedAtMs: nowMs,
    },
    nowMs,
  );
}

function handoffIdentity(handoff: TrustedSignerOuterCorrelation): string {
  const common = {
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
  };
  return stableJson(common);
}

function assertTrustedSignerHandoffTransition(
  current: TransactionWorkflowRecord,
  next: TransactionWorkflowRecord,
): void {
  if (
    current.walletPromptClaim !== null &&
    next.walletPromptClaim !== null &&
    stableJson(current.walletPromptClaim) !== stableJson(next.walletPromptClaim)
  ) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Transaction wallet prelaunch claim identity cannot be replaced in place.',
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
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Trusted signer handoff changed outside its fail-closed transition order.',
    );
  }
}

export class ChromeTransactionWorkflowStorage implements TransactionWorkflowStorage {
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

export class TransactionWorkflowStore {
  readonly #storage: TransactionWorkflowStorage;
  readonly #now: () => number;

  constructor(
    storage: TransactionWorkflowStorage = new ChromeTransactionWorkflowStorage(),
    now: () => number = Date.now,
  ) {
    this.#storage = storage;
    this.#now = now;
  }

  #key(workflowId: string): string {
    return `${STORAGE_PREFIX}${WorkflowIdSchema.parse(workflowId)}`;
  }

  #assertCanonicalStorageKey(key: string, record: TransactionWorkflowRecord): void {
    if (key !== this.#key(record.workflowId)) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Transaction workflow storage key differs from its embedded workflow ID.',
      );
    }
  }

  async get(workflowId: string): Promise<TransactionWorkflowRecord | null> {
    const key = this.#key(workflowId);
    const values = await this.#storage.get(key);
    if (!(key in values)) return null;
    const record = await parseTransactionWorkflowRecord(values[key], this.#now());
    this.#assertCanonicalStorageKey(key, record);
    return record;
  }

  /**
   * Resolves a provider-time prompt authorization to one and only one durable
   * launched workflow. A request-id-only or digest-only match is an identity
   * collision, not a fallback lookup.
   */
  async findExactTrustedSignerLaunch(
    rawRequestId: string,
    rawRequestDigestHex: string,
  ): Promise<TransactionWorkflowRecord> {
    const requestId = z.string().uuid().parse(rawRequestId);
    const requestDigestHex = HexDigestSchema.parse(rawRequestDigestHex);
    if (!this.#storage.getAll) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Transaction workflow storage cannot resolve an exact trusted signer launch.',
      );
    }
    const values = await this.#storage.getAll();
    const exact: TransactionWorkflowRecord[] = [];
    let partialCollision = false;
    for (const [key, raw] of Object.entries(values)) {
      if (!key.startsWith(STORAGE_PREFIX)) continue;
      let record: TransactionWorkflowRecord;
      try {
        record = await parseTransactionWorkflowRecord(raw, this.#now());
        this.#assertCanonicalStorageKey(key, record);
      } catch {
        throw new SolanaClientError(
          'INTENT_MISMATCH',
          'Transaction workflow storage is malformed during trusted signer authorization.',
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
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Trusted signer request ID and digest partially collide with another transaction workflow.',
      );
    }
    if (exact.length !== 1) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Trusted signer request does not identify exactly one transaction workflow.',
      );
    }
    const record = exact[0]!;
    if (record.trustedSignerHandoff?.phase !== 'launch_attempted') {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Trusted signer request is not bound to an exact launched transaction workflow.',
      );
    }
    return record;
  }

  async create(record: TransactionWorkflowRecord): Promise<void> {
    const current = await this.get(record.workflowId);
    if (current !== null) {
      throw new SolanaClientError('INTENT_MISMATCH', 'Transaction workflow already exists.');
    }
    const parsed = await parseTransactionWorkflowRecord(record, this.#now());
    if (
      parsed.revision !== 0 ||
      parsed.walletPromptClaim !== null ||
      parsed.walletPromptClaimBindingDigest !== null ||
      parsed.trustedSignerHandoff !== null ||
      parsed.signedTransactionBase64 !== null ||
      parsed.sendClaim !== null
    ) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Transaction workflow creation must start without side-effect state.',
      );
    }
    await this.#storage.set({ [this.#key(record.workflowId)]: parsed });
  }

  async replace(
    expected: TransactionWorkflowRecord,
    next: TransactionWorkflowRecord,
  ): Promise<void> {
    const current = await this.get(expected.workflowId);
    if (
      current === null ||
      current.revision !== expected.revision ||
      current.bindingDigest !== expected.bindingDigest ||
      current.orchestration.unsignedTransactionDigest !==
        expected.orchestration.unsignedTransactionDigest ||
      current.orchestration.signedTransactionDigest !==
        expected.orchestration.signedTransactionDigest ||
      current.trustedSignerHandoffBindingDigest !== expected.trustedSignerHandoffBindingDigest ||
      current.walletPromptClaimBindingDigest !== expected.walletPromptClaimBindingDigest ||
      stableJson(current.walletPromptClaim) !== stableJson(expected.walletPromptClaim) ||
      next.workflowId !== expected.workflowId ||
      next.revision !== expected.revision + 1 ||
      next.bindingDigest !== expected.bindingDigest
    ) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Transaction workflow revision or byte identity changed concurrently.',
      );
    }
    const parsed = await parseTransactionWorkflowRecord(next, this.#now());
    assertTrustedSignerHandoffTransition(current, parsed);
    await this.#storage.set({ [this.#key(next.workflowId)]: parsed });
  }

  /** Re-read and compare immediately before every external side effect. */
  async assertUnchanged(expected: TransactionWorkflowRecord): Promise<TransactionWorkflowRecord> {
    const current = await this.get(expected.workflowId);
    if (
      current === null ||
      current.revision !== expected.revision ||
      current.bindingDigest !== expected.bindingDigest ||
      current.orchestration.unsignedTransactionDigest !==
        expected.orchestration.unsignedTransactionDigest ||
      current.orchestration.signedTransactionDigest !==
        expected.orchestration.signedTransactionDigest ||
      current.orchestration.signature !== expected.orchestration.signature ||
      current.trustedSignerHandoffBindingDigest !== expected.trustedSignerHandoffBindingDigest ||
      current.walletPromptClaimBindingDigest !== expected.walletPromptClaimBindingDigest ||
      stableJson(current.walletPromptClaim) !== stableJson(expected.walletPromptClaim)
    ) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Transaction workflow changed before an external side effect.',
      );
    }
    return current;
  }

  async remove(workflowId: string): Promise<void> {
    const current = await this.get(workflowId);
    if (current !== null && current.trustedSignerHandoff !== null) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Live trusted signer handoff must be terminalized before workflow removal.',
      );
    }
    await this.#storage.remove(this.#key(workflowId));
  }

  /**
   * Exact whole-record abandonment for an issued request that never launched,
   * or after the caller has independently proved an ambiguous launched session
   * has no terminal outcome. This never creates a prompt-eligible empty record.
   */
  async removeAfterTrustedSignerAbandonment(expected: TransactionWorkflowRecord): Promise<void> {
    const phase = expected.trustedSignerHandoff?.phase;
    const current = await this.get(expected.workflowId);
    if (
      (phase !== 'issued' && phase !== 'launch_attempted') ||
      current === null ||
      current.revision !== expected.revision ||
      current.bindingDigest !== expected.bindingDigest ||
      current.trustedSignerHandoffBindingDigest !== expected.trustedSignerHandoffBindingDigest ||
      current.walletPromptClaimBindingDigest !== expected.walletPromptClaimBindingDigest ||
      stableJson(current.trustedSignerHandoff) !== stableJson(expected.trustedSignerHandoff) ||
      stableJson(current.walletPromptClaim) !== stableJson(expected.walletPromptClaim) ||
      current.walletPromptClaim === null ||
      current.signedTransactionBase64 !== null
    ) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Trusted signer workflow changed before exact abandonment.',
      );
    }
    await this.#storage.remove(this.#key(expected.workflowId));
  }

  /** Exact removal only after a durable cancellation has been ACKed. */
  async removeAfterTrustedSignerCancellation(expected: TransactionWorkflowRecord): Promise<void> {
    const current = await this.get(expected.workflowId);
    if (
      expected.trustedSignerHandoff?.phase !== 'cancelled_pending_ack' ||
      current === null ||
      current.revision !== expected.revision ||
      current.bindingDigest !== expected.bindingDigest ||
      current.trustedSignerHandoffBindingDigest !== expected.trustedSignerHandoffBindingDigest ||
      current.walletPromptClaimBindingDigest !== expected.walletPromptClaimBindingDigest ||
      stableJson(current.trustedSignerHandoff) !== stableJson(expected.trustedSignerHandoff) ||
      stableJson(current.walletPromptClaim) !== stableJson(expected.walletPromptClaim) ||
      current.walletPromptClaim !== null ||
      current.signedTransactionBase64 !== null
    ) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Cancelled trusted signer workflow changed before exact removal.',
      );
    }
    await this.#storage.remove(this.#key(expected.workflowId));
  }

  async list(): Promise<readonly TransactionWorkflowRecord[]> {
    if (!this.#storage.getAll) return [];
    const values = await this.#storage.getAll();
    const records: TransactionWorkflowRecord[] = [];
    for (const [key, raw] of Object.entries(values)) {
      if (!key.startsWith(STORAGE_PREFIX)) continue;
      try {
        const record = await parseTransactionWorkflowRecord(raw, this.#now());
        this.#assertCanonicalStorageKey(key, record);
        records.push(record);
      } catch {
        await this.#storage.remove(key);
      }
    }
    return records.sort((left, right) => left.createdAtMs - right.createdAtMs);
  }

  /**
   * Drops malformed/expired records and terminal signed bytes after a bounded
   * recovery window. Active crash claims inside their TTL are deliberately
   * retained and can only be cleared through the explicit recovery command.
   */
  async purgeInvalidExpiredOrRetainedTerminal(): Promise<number> {
    if (!this.#storage.getAll) return 0;
    const values = await this.#storage.getAll();
    let removed = 0;
    for (const [key, raw] of Object.entries(values)) {
      if (!key.startsWith(STORAGE_FAMILY_PREFIX)) continue;
      if (!key.startsWith(STORAGE_PREFIX)) {
        // Obsolete exact-family records may contain signed bytes or old signer
        // claims. They cannot be migrated into the v4 wallet-session-bound model.
        await this.#storage.remove(key);
        removed += 1;
        continue;
      }
      let record: TransactionWorkflowRecord;
      try {
        record = await parseTransactionWorkflowRecord(raw, this.#now());
        this.#assertCanonicalStorageKey(key, record);
      } catch {
        await this.#storage.remove(key);
        removed += 1;
        continue;
      }
      if (
        ['finalized', 'failed', 'needs_rebuild'].includes(record.orchestration.phase) &&
        this.#now() - record.updatedAtMs >= TERMINAL_TRANSACTION_WORKFLOW_RETENTION_MS
      ) {
        await this.#storage.remove(key);
        removed += 1;
      }
    }
    return removed;
  }
}
