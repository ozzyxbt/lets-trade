import { base64ToBytes, bytesToHex, encodeBase58, sha256 } from '@desk/domain';
import { z } from 'zod';

import {
  ReviewedApiIntentSigningCommandSchema,
  ReviewedOfferSigningCommandSchema,
  type ReviewedApiIntentSigningCommand,
  type ReviewedOfferSigningCommand,
  type ValidatedReviewedMessage,
} from '../bridge/reviewed-message-signing';
import {
  AuthenticatedDocumentBindingSchema,
  type AuthenticatedDocumentBinding,
} from '../bridge/authenticated-document';
import { assertWalletMessageSignatureAuthentic } from '../bridge/transaction-integrity';
import { WorkflowSerialExecutor } from './workflow-execution';

export const REVIEWED_MESSAGE_WORKFLOW_VERSION = 2 as const;
export const MAX_REVIEWED_MESSAGE_WORKFLOW_TTL_MS = 24 * 60 * 60_000;
const STORAGE_PREFIX = 'desk:reviewed-message:v2:';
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
    requestId: z.string().uuid(),
    requestedAtMs: z.number().int().nonnegative(),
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
  completion: ReviewedMessageCompletion | null;
}>;

export type InterruptedReviewedMessagePrompt = Readonly<{
  signingId: string;
  authenticatedDocument: AuthenticatedDocumentBinding;
  reviewedMessage: ReviewedMessageSigningCommand;
  requestedAtMs: number;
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
  if (expectedBinding !== record.bindingDigest || (record.promptClaim && record.completion)) {
    throw new ReviewedMessageWorkflowError(
      'MESSAGE_WORKFLOW_TAMPERED',
      'Persisted reviewed message binding or claim state was tampered.',
    );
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
    completion: null,
  };
  return parseReviewedMessageWorkflowRecord(record, nowMs);
}

async function updateRecord(
  current: ReviewedMessageWorkflowRecord,
  changes: Partial<Pick<ReviewedMessageWorkflowRecord, 'promptClaim' | 'completion'>>,
  nowMs: number,
): Promise<ReviewedMessageWorkflowRecord> {
  return parseReviewedMessageWorkflowRecord(
    { ...current, ...changes, revision: current.revision + 1, updatedAtMs: nowMs },
    nowMs,
  );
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

  async get(signingId: string): Promise<ReviewedMessageWorkflowRecord | null> {
    const key = this.#key(signingId);
    const values = await this.#storage.get(key);
    if (!(key in values)) return null;
    return parseReviewedMessageWorkflowRecord(values[key], this.#now());
  }

  async create(record: ReviewedMessageWorkflowRecord): Promise<void> {
    if ((await this.get(record.signingId)) !== null) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_COLLISION',
        'Reviewed message workflow already exists.',
      );
    }
    await this.#storage.set({
      [this.#key(record.signingId)]: await parseReviewedMessageWorkflowRecord(record, this.#now()),
    });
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
      next.signingId !== expected.signingId ||
      next.bindingDigest !== expected.bindingDigest ||
      next.revision !== expected.revision + 1
    ) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Reviewed message workflow changed concurrently.',
      );
    }
    await this.#storage.set({
      [this.#key(next.signingId)]: await parseReviewedMessageWorkflowRecord(next, this.#now()),
    });
  }

  async assertUnchanged(
    expected: ReviewedMessageWorkflowRecord,
  ): Promise<ReviewedMessageWorkflowRecord> {
    const current = await this.get(expected.signingId);
    if (
      current === null ||
      current.revision !== expected.revision ||
      current.bindingDigest !== expected.bindingDigest
    ) {
      throw new ReviewedMessageWorkflowError(
        'MESSAGE_WORKFLOW_CHANGED',
        'Reviewed message workflow changed before a wallet side effect.',
      );
    }
    return current;
  }

  async remove(signingId: string): Promise<void> {
    await this.#storage.remove(this.#key(signingId));
  }

  async listInterrupted(): Promise<readonly InterruptedReviewedMessagePrompt[]> {
    if (!this.#storage.getAll) return [];
    const values = await this.#storage.getAll();
    const interrupted: InterruptedReviewedMessagePrompt[] = [];
    for (const [key, raw] of Object.entries(values)) {
      if (!key.startsWith(STORAGE_PREFIX)) continue;
      try {
        const record = await parseReviewedMessageWorkflowRecord(raw, this.#now());
        if (record.promptClaim !== null && record.completion === null) {
          interrupted.push({
            signingId: record.signingId,
            authenticatedDocument: record.authenticatedDocument,
            reviewedMessage: record.command,
            requestedAtMs: record.promptClaim.requestedAtMs,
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
        // Obsolete exact-family records may retain raw reviewed messages and
        // signatures but cannot be migrated without a document-epoch bind.
        await this.#storage.remove(key);
        removed += 1;
        continue;
      }
      try {
        await parseReviewedMessageWorkflowRecord(raw, this.#now());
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

export class ReviewedMessageSigningCoordinator {
  readonly #store: ReviewedMessageWorkflowStore;
  readonly #serial = new WorkflowSerialExecutor();
  readonly #now: () => number;

  constructor(store = new ReviewedMessageWorkflowStore(), now: () => number = Date.now) {
    this.#store = store;
    this.#now = now;
  }

  async sign(input: {
    signingId: string;
    command: ReviewedMessageSigningCommand;
    authenticatedDocument: AuthenticatedDocumentBinding;
    validated: ValidatedReviewedMessage;
    expiresAtMs: number;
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
      if (record.completion !== null) return record.completion;
      if (record.promptClaim !== null) {
        throw new ReviewedMessageWorkflowError(
          'INTERRUPTED_MESSAGE_PROMPT',
          'A prior reviewed message prompt was interrupted. Acknowledge it before retrying.',
        );
      }
      const claimed = await updateRecord(
        record,
        {
          promptClaim: {
            requestId: crypto.randomUUID(),
            requestedAtMs: this.#now(),
          },
        },
        this.#now(),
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
        const completed = await updateRecord(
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
      const cleared = await updateRecord(record, { promptClaim: null }, this.#now());
      // Signing IDs are deterministic. A same-route reload must never reuse
      // the old document binding, so explicit acknowledgement abandons this
      // ambiguous record. A later click creates a fresh record bound to the
      // newly authenticated document epoch.
      await this.#store.remove(record.signingId);
      return cleared;
    });
  }
}
