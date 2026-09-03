import {
  createSecretToken,
  normalizeTrustedSignerLaunchSender,
  normalizeTrustedSignerSender,
  parseTrustedSignerOrigin,
  TRUSTED_SIGNER_PROTOCOL,
  TRUSTED_SIGNER_PROTOCOL_VERSION,
  TrustedSignerCancelAckSchema,
  TrustedSignerCapabilityCoordinator,
  TrustedSignerClaimedResponseSchema,
  TrustedSignerCompleteAckSchema,
  TrustedSignerErrorResponseSchema,
  TrustedSignerExternalMessageSchema,
  TrustedSignerFragmentRedeemedResponseSchema,
  TrustedSignerPromptStartedAckSchema,
  TrustedSignerCapabilityRecordSchema,
  type TrustedSignerCapabilityRecord,
  type TrustedSignerDocumentIdentity,
  type TrustedSignerExternalErrorCode,
  type TrustedSignerExternalMessage,
  type TrustedSignerExternalResponse,
  type TrustedSignerCommitPromptStarted,
  type TrustedSignerPromptAuthorizationReceipt,
  type TrustedSignerPromptStartedResult,
  type TrustedSignerRequest,
} from '@desk/wallet-transport';
import { z } from 'zod';

import {
  restrictTrustedSignerSessionStorage,
  TrustedSignerSessionPersistenceError,
  TrustedSignerSessionStore,
  type TrustedSignerSessionStorageArea,
} from './trusted-signer-session-store';

const EXTENSION_ID_PATTERN = /^[a-p]{32}$/u;
const REQUEST_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const REQUEST_DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
const NonnegativeSafeIntegerSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

// Shared across accidental duplicate runtime instances in one MV3 worker.
// Issuance and the two-document redeem/resume sequence use the same tab queue
// so exactly one session record can ever reserve a signer tab.
const SIGNER_TAB_QUEUES = new Map<number, Promise<void>>();

export type TrustedSignerExternalListener = (
  raw: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: TrustedSignerExternalResponse) => void,
) => boolean;

export interface TrustedSignerExternalMessageEvent {
  addListener(listener: TrustedSignerExternalListener): void;
  removeListener(listener: TrustedSignerExternalListener): void;
}

export interface InstallTrustedSignerRuntimeInput {
  configuredSignerOrigin?: string | null | undefined;
  extensionId: string;
  storageSession: TrustedSignerSessionStorageArea;
  onMessageExternal: TrustedSignerExternalMessageEvent;
  authorizePromptStarted?: TrustedSignerPromptStartedAuthorizer;
  now?: () => number;
  createClaimId?: () => string;
}

export type TrustedSignerPromptStartedAuthorizer = (input: {
  request: TrustedSignerRequest;
  claimId: string;
  signerDocument: TrustedSignerDocumentIdentity;
  expectedSignerTabId: number;
  nowMs: number;
  commitPromptStarted: TrustedSignerCommitPromptStarted;
}) => TrustedSignerPromptAuthorizationReceipt | Promise<TrustedSignerPromptAuthorizationReceipt>;

type CoordinatorIssueInput = Parameters<TrustedSignerCapabilityCoordinator['issue']>[0];
export type TrustedSignerRuntimeIssueInput = Omit<
  CoordinatorIssueInput,
  'signerOrigin' | 'extensionId' | 'allowDevelopmentLoopback'
>;
export const TrustedSignerRuntimeIssueResultSchema = z
  .object({
    record: TrustedSignerCapabilityRecordSchema,
    persistedAtMs: NonnegativeSafeIntegerSchema,
  })
  .strict();
export type TrustedSignerRuntimeIssueResult = z.infer<typeof TrustedSignerRuntimeIssueResultSchema>;
type CoordinatorRecoverInput = Parameters<
  TrustedSignerCapabilityCoordinator['recoverCompleted']
>[0];
type CoordinatorHandoffInput = Parameters<
  TrustedSignerCapabilityCoordinator['acknowledgeCompletedHandoff']
>[0];
type CoordinatorCancelledHandoffInput = Parameters<
  TrustedSignerCapabilityCoordinator['acknowledgeCancelledHandoff']
>[0];

type TrustedSignerRuntimeTerminalCommon = Readonly<{
  capability: string;
  claimId: string;
  requestId: string;
  requestDigestHex: string;
  expectedSignerTabId: number;
  request: TrustedSignerCapabilityRecord['request'];
}>;

export type TrustedSignerRuntimeCompletedRequest = TrustedSignerRuntimeTerminalCommon &
  Readonly<{
    phase: 'completed';
    result: Awaited<ReturnType<TrustedSignerCapabilityCoordinator['recoverCompleted']>>;
  }>;

export type TrustedSignerRuntimeCancelledRequest = TrustedSignerRuntimeTerminalCommon &
  Readonly<{
    phase: 'cancelled';
    reason: 'USER_REJECTED' | 'WALLET_UNAVAILABLE' | 'WALLET_ERROR';
    cancelledAtMs: number;
    promptStartedAtMs: number | null;
  }>;

export type TrustedSignerRuntimeTerminalRequest =
  | TrustedSignerRuntimeCompletedRequest
  | TrustedSignerRuntimeCancelledRequest;

export type TrustedSignerRuntimeRecoverCompletedForRequestInput = Readonly<{
  requestId: string;
  requestDigestHex: string;
  nowMs: number;
}>;

export class TrustedSignerTerminalOutcomeUnavailableError extends Error {
  constructor() {
    super('No exact terminal trusted signer request is recoverable');
    this.name = 'TrustedSignerTerminalOutcomeUnavailableError';
  }
}

class TrustedSignerRoutingError extends Error {
  readonly code: TrustedSignerExternalErrorCode;

  constructor(code: TrustedSignerExternalErrorCode) {
    super('Trusted signer external message rejected');
    this.name = 'TrustedSignerRoutingError';
    this.code = code;
  }
}

function errorResponse(code: TrustedSignerExternalErrorCode): TrustedSignerExternalResponse {
  return TrustedSignerErrorResponseSchema.parse({
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    type: 'TRUSTED_SIGNER_ERROR',
    ok: false,
    code,
  });
}

function senderInput(sender: chrome.runtime.MessageSender): {
  origin?: string;
  url?: string;
  tabId?: number;
  documentId?: string;
  frameId?: number;
  documentLifecycle?: string;
} {
  return {
    ...(sender.origin === undefined ? {} : { origin: sender.origin }),
    ...(sender.url === undefined ? {} : { url: sender.url }),
    ...(sender.tab?.id === undefined ? {} : { tabId: sender.tab.id }),
    ...(sender.documentId === undefined ? {} : { documentId: sender.documentId }),
    ...(sender.frameId === undefined ? {} : { frameId: sender.frameId }),
    ...(sender.documentLifecycle === undefined
      ? {}
      : { documentLifecycle: sender.documentLifecycle }),
  };
}

function claimedResponse(record: TrustedSignerCapabilityRecord): TrustedSignerExternalResponse {
  if (record.phase !== 'claimed') {
    throw new TrustedSignerRoutingError('TRANSITION_REJECTED');
  }
  return TrustedSignerClaimedResponseSchema.parse({
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    type: 'TRUSTED_SIGNER_CLAIMED',
    ok: true,
    capability: record.request.body.capability,
    claimId: record.claimId,
    revision: record.revision,
    request: record.request,
  });
}

function fragmentRedeemedResponse(
  record: TrustedSignerCapabilityRecord,
): TrustedSignerExternalResponse {
  if (record.phase !== 'fragment_redeemed') {
    throw new TrustedSignerRoutingError('TRANSITION_REJECTED');
  }
  return TrustedSignerFragmentRedeemedResponseSchema.parse({
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    type: 'TRUSTED_SIGNER_FRAGMENT_REDEEMED',
    ok: true,
    capability: record.request.body.capability,
    resumeDigestHex: record.resumeDigestHex,
    revision: record.revision,
  });
}

function promptStartedAck(result: TrustedSignerPromptStartedResult): TrustedSignerExternalResponse {
  const { record, receipt } = result;
  if (record.phase !== 'prompt_started') {
    throw new TrustedSignerRoutingError('TRANSITION_REJECTED');
  }
  if (
    receipt.promptStartedAtMs !== record.promptStartedAtMs ||
    receipt.providerExpiresAtMs > record.request.body.expiresAtMs
  ) {
    throw new TrustedSignerRoutingError('TRANSITION_REJECTED');
  }
  return TrustedSignerPromptStartedAckSchema.parse({
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    type: 'TRUSTED_SIGNER_PROMPT_STARTED_ACK',
    ok: true,
    capability: record.request.body.capability,
    requestId: record.request.body.requestId,
    requestDigestHex: record.request.requestDigestHex,
    claimId: record.claimId,
    revision: record.revision,
    receipt,
  });
}

function completeAck(record: TrustedSignerCapabilityRecord): TrustedSignerExternalResponse {
  if (record.phase !== 'completed') {
    throw new TrustedSignerRoutingError('TRANSITION_REJECTED');
  }
  return TrustedSignerCompleteAckSchema.parse({
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    type: 'TRUSTED_SIGNER_COMPLETE_ACK',
    ok: true,
    capability: record.request.body.capability,
    requestId: record.request.body.requestId,
    requestDigestHex: record.request.requestDigestHex,
    claimId: record.claimId,
    revision: record.revision,
  });
}

function cancelAck(record: TrustedSignerCapabilityRecord): TrustedSignerExternalResponse {
  if (record.phase !== 'cancelled') {
    throw new TrustedSignerRoutingError('TRANSITION_REJECTED');
  }
  return TrustedSignerCancelAckSchema.parse({
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    type: 'TRUSTED_SIGNER_CANCEL_ACK',
    ok: true,
    capability: record.request.body.capability,
    requestId: record.request.body.requestId,
    requestDigestHex: record.request.requestDigestHex,
    claimId: record.claimId,
    revision: record.revision,
  });
}

/**
 * Inert extension-side transport router. It persists and returns strict protocol
 * state only; it has no wallet/provider dependency and cannot sign or send.
 */
export class TrustedSignerRuntime {
  readonly #signerOrigin: string;
  readonly #extensionId: string;
  readonly #coordinator: TrustedSignerCapabilityCoordinator;
  readonly #now: () => number;
  readonly #createClaimId: () => string;
  readonly #readiness: Promise<void>;
  #readinessFailed = false;
  #readinessFailure: unknown;

  constructor(input: {
    signerOrigin: string;
    extensionId: string;
    store: TrustedSignerSessionStore;
    storageSession: TrustedSignerSessionStorageArea;
    authorizePromptStarted: TrustedSignerPromptStartedAuthorizer;
    now: () => number;
    createClaimId: () => string;
  }) {
    this.#signerOrigin = input.signerOrigin;
    this.#extensionId = input.extensionId;
    this.#coordinator = new TrustedSignerCapabilityCoordinator(
      input.store,
      {
        signerOrigin: input.signerOrigin,
        extensionId: input.extensionId,
      },
      {
        now: input.now,
        authorizePromptStart: ({ next, commitPromptStarted }) =>
          input.authorizePromptStarted({
            request: next.request,
            claimId: next.claimId,
            signerDocument: next.signerDocument,
            expectedSignerTabId: next.expectedSignerTabId,
            nowMs: next.promptStartedAtMs,
            commitPromptStarted,
          }),
      },
    );
    this.#now = input.now;
    this.#createClaimId = input.createClaimId;
    this.#readiness = restrictTrustedSignerSessionStorage(input.storageSession)
      .then(() => this.#coordinator.purgeMalformedOrExpired(this.#now()))
      .then(() => undefined)
      .catch((error: unknown) => {
        // Keep startup rejection observed even if no external message arrives.
        // Every public operation rethrows the same failure and remains closed.
        this.#readinessFailed = true;
        this.#readinessFailure = error;
      });
  }

  async #awaitReady(): Promise<void> {
    await this.#readiness;
    if (this.#readinessFailed) throw this.#readinessFailure;
  }

  async ready(): Promise<void> {
    return this.#awaitReady();
  }

  async #serializedSignerTab<Result>(tabId: number, operation: () => Promise<Result>) {
    if (!Number.isSafeInteger(tabId) || tabId < 0) {
      throw new Error('Trusted signer tab ID is invalid');
    }
    const previous = SIGNER_TAB_QUEUES.get(tabId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(
      () => gate,
      () => gate,
    );
    SIGNER_TAB_QUEUES.set(tabId, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (SIGNER_TAB_QUEUES.get(tabId) === tail) SIGNER_TAB_QUEUES.delete(tabId);
    }
  }

  async #strictStoredRecords(): Promise<TrustedSignerCapabilityRecord[]> {
    const inspected = await this.#coordinator.listStored();
    if (inspected.some((entry) => entry.status === 'malformed')) {
      throw new Error('Trusted signer session storage contains a malformed record');
    }
    return inspected.flatMap((entry) => (entry.status === 'valid' ? [entry.record] : []));
  }

  async issue(input: TrustedSignerRuntimeIssueInput): Promise<TrustedSignerRuntimeIssueResult> {
    await this.#awaitReady();
    return this.#serializedSignerTab(input.expectedSignerTabId, async () => {
      const inputNowMs = NonnegativeSafeIntegerSchema.parse(input.nowMs);
      const operationNowMs = NonnegativeSafeIntegerSchema.parse(this.#now());
      if (operationNowMs < inputNowMs || operationNowMs >= input.request.body.expiresAtMs) {
        throw new Error('Trusted signer issue clock is outside the exact request bounds');
      }
      await this.#coordinator.purgeMalformedOrExpired(operationNowMs);
      const records = await this.#strictStoredRecords();
      if (records.some((record) => record.expectedSignerTabId === input.expectedSignerTabId)) {
        throw new Error('Trusted signer tab already has a session reservation');
      }
      const record = await this.#coordinator.issue({
        ...input,
        nowMs: operationNowMs,
        signerOrigin: this.#signerOrigin,
        extensionId: this.#extensionId,
      });
      const persistedAtMs = NonnegativeSafeIntegerSchema.parse(this.#now());
      if (persistedAtMs < operationNowMs || persistedAtMs >= input.request.body.expiresAtMs) {
        throw new Error('Trusted signer issue expired while persistence completed');
      }
      return TrustedSignerRuntimeIssueResultSchema.parse({ record, persistedAtMs });
    });
  }

  async recoverCompleted(input: CoordinatorRecoverInput) {
    await this.#awaitReady();
    return this.#coordinator.recoverCompleted(input);
  }

  /**
   * Downstream-only recovery for an outer reviewed workflow after MV3 worker
   * suspension. The outer workflow deliberately never persists either random
   * session secret (capability or claim ID). Find one and only one strictly
   * revalidated completed session record by its non-secret public correlation,
   * then derive both secrets in memory. This method is not reachable through
   * onMessageExternal.
   */
  async recoverCompletedForRequest(
    input: TrustedSignerRuntimeRecoverCompletedForRequestInput,
  ): Promise<TrustedSignerRuntimeCompletedRequest> {
    const recovered = await this.lookupCompletedForRequest(input);
    if (recovered === null) {
      throw new Error('No exact completed trusted signer request is recoverable');
    }
    return recovered;
  }

  /**
   * Read-only ACK lookup. A missing exact session correlation is distinct from
   * corruption so an already-authenticated durable outer receipt can finish
   * cleanup after a crash that happened just after session deletion.
   */
  async lookupCompletedForRequest(
    input: TrustedSignerRuntimeRecoverCompletedForRequestInput,
  ): Promise<TrustedSignerRuntimeCompletedRequest | null> {
    const terminal = await this.lookupTerminalForRequest(input);
    if (terminal === null) return null;
    if (terminal.phase !== 'completed') {
      throw new Error('Exact trusted signer session record was cancelled, not completed');
    }
    return terminal;
  }

  async recoverOutcomeForRequest(
    input: TrustedSignerRuntimeRecoverCompletedForRequestInput,
  ): Promise<TrustedSignerRuntimeTerminalRequest> {
    const terminal = await this.lookupTerminalForRequest(input);
    if (terminal === null) {
      throw new TrustedSignerTerminalOutcomeUnavailableError();
    }
    return terminal;
  }

  /** Strict unique lookup shared by completion and cancellation recovery. */
  async lookupTerminalForRequest(
    input: TrustedSignerRuntimeRecoverCompletedForRequestInput,
  ): Promise<TrustedSignerRuntimeTerminalRequest | null> {
    await this.#awaitReady();
    if (
      !REQUEST_ID_PATTERN.test(input.requestId) ||
      !REQUEST_DIGEST_PATTERN.test(input.requestDigestHex) ||
      !Number.isSafeInteger(input.nowMs) ||
      input.nowMs < 0
    ) {
      throw new Error('Trusted signer terminal lookup correlation is invalid');
    }
    const inspected = await this.#coordinator.listStored();
    if (inspected.some((entry) => entry.status === 'malformed')) {
      throw new Error('Trusted signer session storage contains a malformed record');
    }
    const validEntries = inspected.filter((entry) => entry.status === 'valid');
    const partialCollisions = validEntries.filter((entry) => {
      const requestIdMatches = entry.record.request.body.requestId === input.requestId;
      const requestDigestMatches = entry.record.request.requestDigestHex === input.requestDigestHex;
      return requestIdMatches !== requestDigestMatches;
    });
    if (partialCollisions.length > 0) {
      throw new Error('Trusted signer terminal lookup has a partial correlation collision');
    }
    const matches = validEntries.filter(
      (entry) =>
        entry.record.request.body.requestId === input.requestId &&
        entry.record.request.requestDigestHex === input.requestDigestHex,
    );
    if (matches.length > 1) {
      throw new Error('Multiple exact trusted signer session records are recoverable');
    }
    if (matches.length === 0) return null;
    const match = matches[0];
    if (!match || match.status !== 'valid') {
      throw new Error('Trusted signer terminal lookup failed closed');
    }
    const purgeAtMs =
      match.record.phase === 'completed' ||
      match.record.phase === 'prompt_started' ||
      (match.record.phase === 'cancelled' && match.record.promptStartedAtMs !== null)
        ? match.record.request.body.recoveryExpiresAtMs
        : match.record.request.body.expiresAtMs;
    if (input.nowMs >= purgeAtMs) {
      // The authenticated outer receipt is now the only authority needed for
      // cleanup. Remove the inclusively expired session record first; a failed
      // removal remains an error and is never disguised as absence.
      await this.#coordinator.purgeMalformedOrExpired(input.nowMs);
      return null;
    }
    if (match.record.phase !== 'completed' && match.record.phase !== 'cancelled') {
      throw new Error('Exact trusted signer session record is not terminal');
    }
    const capability = match.record.request.body.capability;
    const claimId = match.record.claimId;
    const common = {
      capability,
      claimId,
      requestId: input.requestId,
      requestDigestHex: input.requestDigestHex,
      expectedSignerTabId: match.record.expectedSignerTabId,
      request: match.record.request,
    } as const;
    if (match.record.phase === 'cancelled') {
      return {
        ...common,
        phase: 'cancelled',
        reason: match.record.reason,
        cancelledAtMs: match.record.cancelledAtMs,
        promptStartedAtMs: match.record.promptStartedAtMs,
      };
    }
    const result = await this.#coordinator.recoverCompleted({
      capability,
      claimId,
      requestId: input.requestId,
      requestDigestHex: input.requestDigestHex,
      nowMs: input.nowMs,
    });
    return {
      ...common,
      phase: 'completed',
      result,
    };
  }

  async acknowledgeCompletedHandoff(input: CoordinatorHandoffInput) {
    await this.#awaitReady();
    return this.#coordinator.acknowledgeCompletedHandoff(input);
  }

  async acknowledgeCancelledHandoff(input: CoordinatorCancelledHandoffInput) {
    await this.#awaitReady();
    return this.#coordinator.acknowledgeCancelledHandoff(input);
  }

  async purgeMalformedOrExpired(nowMs = this.#now()) {
    await this.#awaitReady();
    return this.#coordinator.purgeMalformedOrExpired(nowMs);
  }

  readonly listener: TrustedSignerExternalListener = (raw, sender, sendResponse) => {
    const deliver = (response: TrustedSignerExternalResponse): void => {
      try {
        sendResponse(response);
      } catch {
        // The sender may have navigated away. State was already persisted and
        // must never be rolled back or retried because delivery was lost.
      }
    };
    void this.#route(raw, sender).then(deliver, () => {
      // No external input or persistence error should escape #route. Keep an
      // unexpected implementation failure observed and return no details.
      try {
        deliver(errorResponse('INTERNAL_ERROR'));
      } catch {
        // Even response construction must not create an unhandled rejection.
      }
    });
    return true;
  };

  #releaseClaimedRequest(record: TrustedSignerCapabilityRecord): TrustedSignerExternalResponse {
    if (record.phase !== 'claimed') {
      throw new TrustedSignerRoutingError('TRANSITION_REJECTED');
    }
    const nowMs = this.#now();
    if (
      !Number.isSafeInteger(nowMs) ||
      nowMs < record.request.body.issuedAtMs ||
      nowMs >= record.request.body.expiresAtMs
    ) {
      throw new TrustedSignerRoutingError('TRANSITION_REJECTED');
    }
    return claimedResponse(record);
  }

  async #requiredRecord(capability: string): Promise<TrustedSignerCapabilityRecord> {
    const inspected = await this.#coordinator.readStored(capability);
    if (inspected.status !== 'valid') {
      throw new TrustedSignerRoutingError('CAPABILITY_UNAVAILABLE');
    }
    return inspected.record;
  }

  #normalizeLaunchSender(
    record: TrustedSignerCapabilityRecord,
    sender: chrome.runtime.MessageSender,
  ) {
    try {
      return normalizeTrustedSignerLaunchSender(senderInput(sender), {
        signerOrigin: this.#signerOrigin,
        tabId: record.expectedSignerTabId,
        extensionId: this.#extensionId,
        capability: record.request.body.capability,
        ...(record.phase === 'fragment_redeemed'
          ? { documentId: record.launchDocument.documentId }
          : {}),
      });
    } catch {
      throw new TrustedSignerRoutingError('UNTRUSTED_SENDER');
    }
  }

  #normalizeSender(
    record: TrustedSignerCapabilityRecord,
    sender: chrome.runtime.MessageSender,
  ): TrustedSignerDocumentIdentity {
    if (record.phase === 'pending' || record.phase === 'fragment_redeemed') {
      throw new TrustedSignerRoutingError('TRANSITION_REJECTED');
    }
    try {
      return normalizeTrustedSignerSender(senderInput(sender), {
        signerOrigin: this.#signerOrigin,
        tabId: record.expectedSignerTabId,
        extensionId: this.#extensionId,
        resumeDigestHex: record.resumeDigestHex,
        documentId: record.signerDocument.documentId,
      });
    } catch {
      throw new TrustedSignerRoutingError('UNTRUSTED_SENDER');
    }
  }

  async #handleSecretHello(
    message: Extract<TrustedSignerExternalMessage, { type: 'TRUSTED_SIGNER_SECRET_HELLO' }>,
    sender: chrome.runtime.MessageSender,
  ): Promise<TrustedSignerExternalResponse> {
    const initial = await this.#requiredRecord(message.capability);
    const launchDocument = this.#normalizeLaunchSender(initial, sender);
    return this.#serializedSignerTab(initial.expectedSignerTabId, async () => {
      const current = await this.#requiredRecord(message.capability);
      const exactLaunchDocument = this.#normalizeLaunchSender(current, sender);
      if (JSON.stringify(exactLaunchDocument) !== JSON.stringify(launchDocument)) {
        throw new TrustedSignerRoutingError('UNTRUSTED_SENDER');
      }
      if (current.phase === 'fragment_redeemed') return fragmentRedeemedResponse(current);
      if (current.phase !== 'pending') {
        throw new TrustedSignerRoutingError('TRANSITION_REJECTED');
      }
      const redeemed = await this.#coordinator.redeem({
        capability: message.capability,
        launchDocument,
        nowMs: this.#now(),
      });
      return fragmentRedeemedResponse(redeemed);
    });
  }

  async #handleResume(
    message: Extract<TrustedSignerExternalMessage, { type: 'TRUSTED_SIGNER_RESUME' }>,
    sender: chrome.runtime.MessageSender,
  ): Promise<TrustedSignerExternalResponse> {
    const tabId = sender.tab?.id;
    if (tabId === undefined) throw new TrustedSignerRoutingError('UNTRUSTED_SENDER');
    return this.#serializedSignerTab(tabId, async () => {
      const records = await this.#strictStoredRecords();
      const matches = records.filter((record) => record.expectedSignerTabId === tabId);
      if (matches.length !== 1) {
        throw new TrustedSignerRoutingError('CAPABILITY_UNAVAILABLE');
      }
      const current = matches[0];
      if (
        !current ||
        current.phase !== 'fragment_redeemed' ||
        current.resumeDigestHex !== message.resumeDigestHex
      ) {
        throw new TrustedSignerRoutingError('CAPABILITY_UNAVAILABLE');
      }
      let signerDocument: TrustedSignerDocumentIdentity;
      try {
        signerDocument = normalizeTrustedSignerSender(senderInput(sender), {
          signerOrigin: this.#signerOrigin,
          tabId,
          extensionId: this.#extensionId,
          resumeDigestHex: current.resumeDigestHex,
        });
      } catch {
        throw new TrustedSignerRoutingError('UNTRUSTED_SENDER');
      }
      const claimed = await this.#coordinator.claim({
        capability: current.request.body.capability,
        resumeDigestHex: message.resumeDigestHex,
        claimId: this.#createClaimId(),
        signerDocument,
        nowMs: this.#now(),
      });
      return this.#releaseClaimedRequest(claimed);
    });
  }

  async #handlePromptStarted(
    message: Extract<TrustedSignerExternalMessage, { type: 'TRUSTED_SIGNER_PROMPT_STARTED' }>,
    sender: chrome.runtime.MessageSender,
  ): Promise<TrustedSignerExternalResponse> {
    const record = await this.#requiredRecord(message.capability);
    const signerDocument = this.#normalizeSender(record, sender);
    const result = await this.#coordinator.markPromptStarted({
      capability: message.capability,
      claimId: message.claimId,
      requestId: message.requestId,
      requestDigestHex: message.requestDigestHex,
      signerDocument,
      nowMs: this.#now(),
    });
    // Duplicate PROMPT_STARTED messages are deliberately rejected by the
    // coordinator. Returning another ACK could authorize a second provider
    // prompt after response loss or worker restart.
    return promptStartedAck(result);
  }

  async #handleComplete(
    message: Extract<TrustedSignerExternalMessage, { type: 'TRUSTED_SIGNER_COMPLETE' }>,
    sender: chrome.runtime.MessageSender,
  ): Promise<TrustedSignerExternalResponse> {
    const record = await this.#requiredRecord(message.capability);
    const signerDocument = this.#normalizeSender(record, sender);
    const next = await this.#coordinator.complete({
      capability: message.capability,
      claimId: message.claimId,
      requestId: message.requestId,
      requestDigestHex: message.requestDigestHex,
      signerDocument,
      result: message.result,
      nowMs: this.#now(),
    });
    return completeAck(next);
  }

  async #handleCancel(
    message: Extract<TrustedSignerExternalMessage, { type: 'TRUSTED_SIGNER_CANCEL' }>,
    sender: chrome.runtime.MessageSender,
  ): Promise<TrustedSignerExternalResponse> {
    const record = await this.#requiredRecord(message.capability);
    const signerDocument = this.#normalizeSender(record, sender);
    if (record.phase === 'cancelled') {
      const nowMs = this.#now();
      const purgeAtMs =
        record.promptStartedAtMs === null
          ? record.request.body.expiresAtMs
          : record.request.body.recoveryExpiresAtMs;
      if (
        record.reason !== message.reason ||
        record.claimId !== message.claimId ||
        record.request.body.requestId !== message.requestId ||
        record.request.requestDigestHex !== message.requestDigestHex ||
        !Number.isSafeInteger(nowMs) ||
        nowMs >= purgeAtMs
      ) {
        throw new TrustedSignerRoutingError('TRANSITION_REJECTED');
      }
      return cancelAck(record);
    }
    const next = await this.#coordinator.cancel({
      capability: message.capability,
      claimId: message.claimId,
      requestId: message.requestId,
      requestDigestHex: message.requestDigestHex,
      signerDocument,
      reason: message.reason,
      nowMs: this.#now(),
    });
    return cancelAck(next);
  }

  async #dispatch(
    message: TrustedSignerExternalMessage,
    sender: chrome.runtime.MessageSender,
  ): Promise<TrustedSignerExternalResponse> {
    switch (message.type) {
      case 'TRUSTED_SIGNER_SECRET_HELLO':
        return this.#handleSecretHello(message, sender);
      case 'TRUSTED_SIGNER_RESUME':
        return this.#handleResume(message, sender);
      case 'TRUSTED_SIGNER_PROMPT_STARTED':
        return this.#handlePromptStarted(message, sender);
      case 'TRUSTED_SIGNER_COMPLETE':
        return this.#handleComplete(message, sender);
      case 'TRUSTED_SIGNER_CANCEL':
        return this.#handleCancel(message, sender);
    }
  }

  async #route(
    raw: unknown,
    sender: chrome.runtime.MessageSender,
  ): Promise<TrustedSignerExternalResponse> {
    const parsed = TrustedSignerExternalMessageSchema.safeParse(raw);
    if (!parsed.success) return errorResponse('INVALID_MESSAGE');
    try {
      await this.#awaitReady();
    } catch {
      return errorResponse('PERSISTENCE_FAILED');
    }
    try {
      // A worker can remain alive beyond a capability's privacy deadline.
      // Every otherwise valid external message therefore performs the same
      // inclusive, serialized cleanup as startup before touching its target.
      await this.#coordinator.purgeMalformedOrExpired(this.#now());
      return await this.#dispatch(parsed.data, sender);
    } catch (error) {
      if (error instanceof TrustedSignerRoutingError) return errorResponse(error.code);
      if (error instanceof TrustedSignerSessionPersistenceError) {
        return errorResponse('PERSISTENCE_FAILED');
      }
      return errorResponse('TRANSITION_REJECTED');
    }
  }
}

/**
 * Installs the listener only for a configured exact HTTPS signer origin. Blank
 * default builds return `null` and never touch `onMessageExternal`.
 */
export function installTrustedSignerRuntime(
  input: InstallTrustedSignerRuntimeInput,
): TrustedSignerRuntime | null {
  if (input.configuredSignerOrigin === undefined || input.configuredSignerOrigin === null) {
    return null;
  }
  if (input.configuredSignerOrigin === '') return null;
  const signerOrigin = parseTrustedSignerOrigin(input.configuredSignerOrigin);
  if (!EXTENSION_ID_PATTERN.test(input.extensionId)) {
    throw new Error('Trusted signer runtime requires the exact public extension ID');
  }
  if (typeof input.storageSession.setAccessLevel !== 'function') {
    throw new Error('Trusted signer runtime requires Chrome 106 session storage controls');
  }
  if (typeof input.authorizePromptStarted !== 'function') {
    throw new Error('Configured trusted signer runtime requires provider-time authorization');
  }
  const runtime = new TrustedSignerRuntime({
    signerOrigin,
    extensionId: input.extensionId,
    store: new TrustedSignerSessionStore(input.storageSession),
    storageSession: input.storageSession,
    authorizePromptStarted: input.authorizePromptStarted,
    now: input.now ?? Date.now,
    createClaimId: input.createClaimId ?? createSecretToken,
  });
  // MV3 event listeners must be installed synchronously during worker module
  // evaluation. The listener holds valid message channels until readiness has
  // restricted storage access and completed startup cleanup.
  input.onMessageExternal.addListener(runtime.listener);
  return runtime;
}

export function uninstallTrustedSignerRuntime(
  runtime: TrustedSignerRuntime,
  onMessageExternal: TrustedSignerExternalMessageEvent,
): void {
  onMessageExternal.removeListener(runtime.listener);
}
