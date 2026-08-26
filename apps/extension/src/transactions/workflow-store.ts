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

export const TRANSACTION_WORKFLOW_RECORD_VERSION = 2 as const;
export const MAX_TRANSACTION_WORKFLOW_TTL_MS = 24 * 60 * 60_000;
export const MAX_TRANSACTION_WORKFLOW_RECOVERY_MS = 24 * 60 * 60_000;
export const TERMINAL_TRANSACTION_WORKFLOW_RETENTION_MS = 24 * 60 * 60_000;
const STORAGE_PREFIX = 'desk:transaction-workflow:v2:';
const STORAGE_FAMILY_PREFIX = 'desk:transaction-workflow:';

const WorkflowIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);
const HexDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);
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
    generation: z.number().int().nonnegative(),
    requestId: z.string().uuid(),
    requestedAtMs: z.number().int().nonnegative(),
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

async function computeBindingDigest(input: {
  workflowId: string;
  reviewedTransaction: ReviewedTransactionCommand;
  authenticatedDocument: AuthenticatedDocumentBinding;
  unsignedTransactionDigest: string;
  expiresAtMs: number;
}): Promise<string> {
  const stableJson = (value: unknown): string => {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
      .join(',')}}`;
  };
  const binding = stableJson([
    TRANSACTION_WORKFLOW_RECORD_VERSION,
    input.workflowId,
    input.authenticatedDocument,
    input.reviewedTransaction,
    input.unsignedTransactionDigest,
    input.expiresAtMs,
  ]);
  return bytesToHex(await sha256(new TextEncoder().encode(binding)));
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
      orchestration.phase !== 'awaiting_signature')
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Persisted wallet prompt claim is invalid.');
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
      | 'orchestration'
      | 'signedTransactionBase64'
      | 'walletPromptClaim'
      | 'sendClaim'
      | 'altLifecycleState'
    >
  >,
  nowMs = Date.now(),
): Promise<TransactionWorkflowRecord> {
  return parseTransactionWorkflowRecord(
    {
      ...current,
      ...changes,
      revision: current.revision + 1,
      updatedAtMs: nowMs,
    },
    nowMs,
  );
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

  async get(workflowId: string): Promise<TransactionWorkflowRecord | null> {
    const key = this.#key(workflowId);
    const values = await this.#storage.get(key);
    if (!(key in values)) return null;
    return parseTransactionWorkflowRecord(values[key], this.#now());
  }

  async create(record: TransactionWorkflowRecord): Promise<void> {
    const current = await this.get(record.workflowId);
    if (current !== null) {
      throw new SolanaClientError('INTENT_MISMATCH', 'Transaction workflow already exists.');
    }
    const parsed = await parseTransactionWorkflowRecord(record, this.#now());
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
      current.orchestration.signature !== expected.orchestration.signature
    ) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Transaction workflow changed before an external side effect.',
      );
    }
    return current;
  }

  async remove(workflowId: string): Promise<void> {
    await this.#storage.remove(this.#key(workflowId));
  }

  async list(): Promise<readonly TransactionWorkflowRecord[]> {
    if (!this.#storage.getAll) return [];
    const values = await this.#storage.getAll();
    const records: TransactionWorkflowRecord[] = [];
    for (const [key, raw] of Object.entries(values)) {
      if (!key.startsWith(STORAGE_PREFIX)) continue;
      try {
        records.push(await parseTransactionWorkflowRecord(raw, this.#now()));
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
        // Obsolete exact-family records may contain signed transaction bytes.
        // They cannot be migrated without the v2 authenticated-document bind.
        await this.#storage.remove(key);
        removed += 1;
        continue;
      }
      let record: TransactionWorkflowRecord;
      try {
        record = await parseTransactionWorkflowRecord(raw, this.#now());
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
