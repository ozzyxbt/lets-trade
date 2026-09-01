import { z } from 'zod';

import {
  MAX_TRUSTED_SIGNER_REQUEST_TTL_MS,
  TrustedSignerDocumentIdentitySchema,
  TrustedSignerRequestSchema,
  TrustedSignerResultSchema,
  validateTrustedSignerRequest,
  type TrustedSignerDocumentIdentity,
  type TrustedSignerRequest,
  type TrustedSignerResult,
} from './protocol.js';

const SecretTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const NonnegativeSafeIntegerSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const CommonRecordShape = {
  version: z.literal(1),
  revision: NonnegativeSafeIntegerSchema,
  expectedSignerTabId: NonnegativeSafeIntegerSchema,
  request: TrustedSignerRequestSchema,
} as const;

const PendingRecordSchema = z
  .object({
    ...CommonRecordShape,
    phase: z.literal('pending'),
  })
  .strict();

const ClaimedRecordSchema = z
  .object({
    ...CommonRecordShape,
    phase: z.literal('claimed'),
    claimId: SecretTokenSchema,
    signerDocument: TrustedSignerDocumentIdentitySchema,
    claimedAtMs: NonnegativeSafeIntegerSchema,
  })
  .strict();

const PromptStartedRecordSchema = z
  .object({
    ...CommonRecordShape,
    phase: z.literal('prompt_started'),
    claimId: SecretTokenSchema,
    signerDocument: TrustedSignerDocumentIdentitySchema,
    claimedAtMs: NonnegativeSafeIntegerSchema,
    promptStartedAtMs: NonnegativeSafeIntegerSchema,
  })
  .strict();

const CompletedRecordSchema = z
  .object({
    ...CommonRecordShape,
    phase: z.literal('completed'),
    claimId: SecretTokenSchema,
    signerDocument: TrustedSignerDocumentIdentitySchema,
    claimedAtMs: NonnegativeSafeIntegerSchema,
    promptStartedAtMs: NonnegativeSafeIntegerSchema,
    completedAtMs: NonnegativeSafeIntegerSchema,
    result: TrustedSignerResultSchema,
  })
  .strict();

const CancelledRecordSchema = z
  .object({
    ...CommonRecordShape,
    phase: z.literal('cancelled'),
    claimId: SecretTokenSchema,
    signerDocument: TrustedSignerDocumentIdentitySchema,
    claimedAtMs: NonnegativeSafeIntegerSchema,
    promptStartedAtMs: NonnegativeSafeIntegerSchema.nullable(),
    cancelledAtMs: NonnegativeSafeIntegerSchema,
    reason: z.enum(['USER_REJECTED', 'WALLET_UNAVAILABLE', 'WALLET_ERROR']),
  })
  .strict();

export const TrustedSignerCapabilityRecordSchema = z.discriminatedUnion('phase', [
  PendingRecordSchema,
  ClaimedRecordSchema,
  PromptStartedRecordSchema,
  CompletedRecordSchema,
  CancelledRecordSchema,
]);

export type TrustedSignerCapabilityRecord = z.infer<typeof TrustedSignerCapabilityRecordSchema>;
type ClaimedTrustedSignerCapabilityRecord = Exclude<
  TrustedSignerCapabilityRecord,
  { phase: 'pending' }
>;

function assertNow(nowMs: number): void {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new Error('Trusted signer transition time must be a nonnegative safe integer');
  }
}

function assertUsable(record: TrustedSignerCapabilityRecord, nowMs: number): void {
  assertNow(nowMs);
  if (
    nowMs < record.request.body.issuedAtMs ||
    nowMs >= record.request.body.expiresAtMs ||
    record.request.body.expiresAtMs - record.request.body.issuedAtMs >
      MAX_TRUSTED_SIGNER_REQUEST_TTL_MS
  ) {
    throw new Error('Trusted signer capability expired');
  }
}

function sameDocument(
  left: TrustedSignerDocumentIdentity,
  right: TrustedSignerDocumentIdentity,
): boolean {
  return (
    left.origin === right.origin &&
    left.pathname === right.pathname &&
    left.tabId === right.tabId &&
    left.documentId === right.documentId &&
    left.frameId === right.frameId
  );
}

function assertClaim(
  record: ClaimedTrustedSignerCapabilityRecord,
  input: {
    claimId: string;
    requestId: string;
    requestDigestHex: string;
    signerDocument: TrustedSignerDocumentIdentity;
  },
): void {
  if (
    record.claimId !== input.claimId ||
    record.request.body.requestId !== input.requestId ||
    record.request.requestDigestHex !== input.requestDigestHex ||
    !sameDocument(record.signerDocument, input.signerDocument)
  ) {
    throw new Error('Trusted signer claim differs from its exact request or document');
  }
}

export async function issueTrustedSignerCapability(input: {
  request: TrustedSignerRequest;
  expectedSignerTabId: number;
  nowMs: number;
  signerOrigin: string;
  extensionId: string;
  allowDevelopmentLoopback?: boolean;
}): Promise<TrustedSignerCapabilityRecord> {
  const request = await validateTrustedSignerRequest(input.request, {
    nowMs: input.nowMs,
    signerOrigin: input.signerOrigin,
    extensionId: input.extensionId,
    ...(input.allowDevelopmentLoopback === undefined
      ? {}
      : { allowDevelopmentLoopback: input.allowDevelopmentLoopback }),
  });
  if (!Number.isSafeInteger(input.expectedSignerTabId) || input.expectedSignerTabId < 0) {
    throw new Error('Trusted signer tab ID must be a nonnegative safe integer');
  }
  return TrustedSignerCapabilityRecordSchema.parse({
    version: 1,
    revision: 0,
    phase: 'pending',
    expectedSignerTabId: input.expectedSignerTabId,
    request,
  });
}

export function claimTrustedSignerCapability(input: {
  record: TrustedSignerCapabilityRecord;
  capability: string;
  claimId: string;
  signerDocument: TrustedSignerDocumentIdentity;
  nowMs: number;
}): TrustedSignerCapabilityRecord {
  const record = TrustedSignerCapabilityRecordSchema.parse(input.record);
  assertUsable(record, input.nowMs);
  if (record.phase !== 'pending') {
    throw new Error('Trusted signer capability was already claimed');
  }
  const signerDocument = TrustedSignerDocumentIdentitySchema.parse(input.signerDocument);
  if (
    input.capability !== record.request.body.capability ||
    signerDocument.tabId !== record.expectedSignerTabId ||
    signerDocument.origin !== record.request.body.context.signerOrigin
  ) {
    throw new Error('Trusted signer capability came from a different tab or origin');
  }
  return TrustedSignerCapabilityRecordSchema.parse({
    ...record,
    revision: record.revision + 1,
    phase: 'claimed',
    claimId: SecretTokenSchema.parse(input.claimId),
    signerDocument,
    claimedAtMs: input.nowMs,
  });
}

export function markTrustedSignerPromptStarted(input: {
  record: TrustedSignerCapabilityRecord;
  claimId: string;
  requestId: string;
  requestDigestHex: string;
  signerDocument: TrustedSignerDocumentIdentity;
  nowMs: number;
}): TrustedSignerCapabilityRecord {
  const record = TrustedSignerCapabilityRecordSchema.parse(input.record);
  assertUsable(record, input.nowMs);
  if (record.phase !== 'claimed') {
    throw new Error('Trusted signer prompt cannot start from the current phase');
  }
  if (input.nowMs < record.claimedAtMs) {
    throw new Error('Trusted signer transition time moved backwards');
  }
  assertClaim(record, input);
  return TrustedSignerCapabilityRecordSchema.parse({
    ...record,
    revision: record.revision + 1,
    phase: 'prompt_started',
    promptStartedAtMs: input.nowMs,
  });
}

function assertResultMatchesRequest(
  request: TrustedSignerRequest,
  result: TrustedSignerResult,
): void {
  if (result.operation !== request.body.operation) {
    throw new Error('Trusted signer returned a different operation');
  }
  if (request.body.expectedAddress !== null && result.address !== request.body.expectedAddress) {
    throw new Error('Trusted signer returned a different account');
  }
}

function sameTrustedSignerResult(left: TrustedSignerResult, right: TrustedSignerResult): boolean {
  if (left.operation !== right.operation || left.address !== right.address) return false;
  switch (left.operation) {
    case 'connect':
      return true;
    case 'signMessage':
      return (
        right.operation === 'signMessage' &&
        left.signedMessageBase64 === right.signedMessageBase64 &&
        left.signatureBase64 === right.signatureBase64
      );
    case 'signTransaction':
      return (
        right.operation === 'signTransaction' &&
        left.signedTransactionBase64 === right.signedTransactionBase64
      );
  }
}

export function completeTrustedSignerCapability(input: {
  record: TrustedSignerCapabilityRecord;
  claimId: string;
  requestId: string;
  requestDigestHex: string;
  signerDocument: TrustedSignerDocumentIdentity;
  result: TrustedSignerResult;
  nowMs: number;
}): TrustedSignerCapabilityRecord {
  const record = TrustedSignerCapabilityRecordSchema.parse(input.record);
  assertNow(input.nowMs);
  if (input.nowMs >= record.request.body.recoveryExpiresAtMs) {
    throw new Error('Trusted signer completion reached its bounded recovery expiry');
  }
  const result = TrustedSignerResultSchema.parse(input.result);
  if (record.phase === 'completed') {
    assertClaim(record, input);
    assertResultMatchesRequest(record.request, result);
    if (!sameTrustedSignerResult(record.result, result)) {
      throw new Error('Trusted signer duplicate completion returned different exact bytes');
    }
    return record;
  }
  if (record.phase !== 'prompt_started') {
    throw new Error('Trusted signer completion requires a persisted prompt-start transition');
  }
  if (input.nowMs < record.promptStartedAtMs) {
    throw new Error('Trusted signer transition time moved backwards');
  }
  assertClaim(record, input);
  assertResultMatchesRequest(record.request, result);
  return TrustedSignerCapabilityRecordSchema.parse({
    ...record,
    revision: record.revision + 1,
    phase: 'completed',
    completedAtMs: input.nowMs,
    result,
  });
}

export function recoverTrustedSignerCompletedResult(input: {
  record: TrustedSignerCapabilityRecord;
  capability: string;
  claimId: string;
  requestId: string;
  requestDigestHex: string;
  nowMs: number;
}): TrustedSignerResult {
  const record = TrustedSignerCapabilityRecordSchema.parse(input.record);
  assertNow(input.nowMs);
  if (input.nowMs >= record.request.body.recoveryExpiresAtMs) {
    throw new Error('Completed trusted signer result reached its bounded recovery expiry');
  }
  if (
    record.phase !== 'completed' ||
    record.request.body.capability !== input.capability ||
    record.claimId !== input.claimId ||
    record.request.body.requestId !== input.requestId ||
    record.request.requestDigestHex !== input.requestDigestHex
  ) {
    throw new Error('No exact completed trusted signer result is recoverable');
  }
  const result = TrustedSignerResultSchema.parse(record.result);
  assertResultMatchesRequest(record.request, result);
  return result;
}

export function verifyTrustedSignerCompletedHandoff(input: {
  record: TrustedSignerCapabilityRecord;
  capability: string;
  claimId: string;
  requestId: string;
  requestDigestHex: string;
  result: TrustedSignerResult;
  nowMs: number;
}): TrustedSignerResult {
  const recovered = recoverTrustedSignerCompletedResult(input);
  const handedOff = TrustedSignerResultSchema.parse(input.result);
  if (!sameTrustedSignerResult(recovered, handedOff)) {
    throw new Error('Trusted signer handoff differs from the exact completed result bytes');
  }
  return recovered;
}

export function verifyTrustedSignerCancelledHandoff(input: {
  record: TrustedSignerCapabilityRecord;
  capability: string;
  claimId: string;
  requestId: string;
  requestDigestHex: string;
  reason: 'USER_REJECTED' | 'WALLET_UNAVAILABLE' | 'WALLET_ERROR';
  cancelledAtMs: number;
  promptStartedAtMs: number | null;
  nowMs: number;
}): void {
  const record = TrustedSignerCapabilityRecordSchema.parse(input.record);
  assertNow(input.nowMs);
  if (input.nowMs >= trustedSignerCapabilityPurgeAtMs(record)) {
    throw new Error('Cancelled trusted signer handoff reached its bounded recovery expiry');
  }
  if (
    record.phase !== 'cancelled' ||
    record.request.body.capability !== input.capability ||
    record.claimId !== input.claimId ||
    record.request.body.requestId !== input.requestId ||
    record.request.requestDigestHex !== input.requestDigestHex ||
    record.reason !== input.reason ||
    record.cancelledAtMs !== input.cancelledAtMs ||
    record.promptStartedAtMs !== input.promptStartedAtMs
  ) {
    throw new Error('No exact cancelled trusted signer handoff is acknowledgeable');
  }
}

export function trustedSignerCapabilityPurgeAtMs(rawRecord: TrustedSignerCapabilityRecord): number {
  const record = TrustedSignerCapabilityRecordSchema.parse(rawRecord);
  return record.phase === 'completed' ||
    record.phase === 'prompt_started' ||
    (record.phase === 'cancelled' && record.promptStartedAtMs !== null)
    ? record.request.body.recoveryExpiresAtMs
    : record.request.body.expiresAtMs;
}

export function cancelTrustedSignerCapability(input: {
  record: TrustedSignerCapabilityRecord;
  claimId: string;
  requestId: string;
  requestDigestHex: string;
  signerDocument: TrustedSignerDocumentIdentity;
  reason: 'USER_REJECTED' | 'WALLET_UNAVAILABLE' | 'WALLET_ERROR';
  nowMs: number;
}): TrustedSignerCapabilityRecord {
  const record = TrustedSignerCapabilityRecordSchema.parse(input.record);
  assertNow(input.nowMs);
  if (record.phase !== 'claimed' && record.phase !== 'prompt_started') {
    throw new Error('Trusted signer cancellation cannot change a terminal capability');
  }
  const cancellationExpiresAtMs =
    record.phase === 'prompt_started'
      ? record.request.body.recoveryExpiresAtMs
      : record.request.body.expiresAtMs;
  if (input.nowMs >= cancellationExpiresAtMs) {
    throw new Error('Trusted signer cancellation reached its bounded expiry');
  }
  const previousAtMs =
    record.phase === 'prompt_started' ? record.promptStartedAtMs : record.claimedAtMs;
  if (input.nowMs < previousAtMs) {
    throw new Error('Trusted signer transition time moved backwards');
  }
  assertClaim(record, input);
  return TrustedSignerCapabilityRecordSchema.parse({
    ...record,
    revision: record.revision + 1,
    phase: 'cancelled',
    promptStartedAtMs: record.phase === 'prompt_started' ? record.promptStartedAtMs : null,
    cancelledAtMs: input.nowMs,
    reason: input.reason,
  });
}
