import {
  createSecretToken,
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
  TrustedSignerPromptStartedAckSchema,
  type TrustedSignerCapabilityRecord,
  type TrustedSignerDocumentIdentity,
  type TrustedSignerExternalErrorCode,
  type TrustedSignerExternalMessage,
  type TrustedSignerExternalResponse,
} from '@desk/wallet-transport';

import {
  restrictTrustedSignerSessionStorage,
  TrustedSignerSessionPersistenceError,
  TrustedSignerSessionStore,
  type TrustedSignerSessionStorageArea,
} from './trusted-signer-session-store';

const EXTENSION_ID_PATTERN = /^[a-p]{32}$/u;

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
  now?: () => number;
  createClaimId?: () => string;
}

type CoordinatorIssueInput = Parameters<TrustedSignerCapabilityCoordinator['issue']>[0];
export type TrustedSignerRuntimeIssueInput = Omit<
  CoordinatorIssueInput,
  'signerOrigin' | 'extensionId' | 'allowDevelopmentLoopback'
>;
type CoordinatorRecoverInput = Parameters<
  TrustedSignerCapabilityCoordinator['recoverCompleted']
>[0];
type CoordinatorHandoffInput = Parameters<
  TrustedSignerCapabilityCoordinator['acknowledgeCompletedHandoff']
>[0];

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

function promptStartedAck(record: TrustedSignerCapabilityRecord): TrustedSignerExternalResponse {
  if (record.phase !== 'prompt_started') {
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
    now: () => number;
    createClaimId: () => string;
  }) {
    this.#signerOrigin = input.signerOrigin;
    this.#extensionId = input.extensionId;
    this.#coordinator = new TrustedSignerCapabilityCoordinator(input.store, {
      signerOrigin: input.signerOrigin,
      extensionId: input.extensionId,
    });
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

  async issue(input: TrustedSignerRuntimeIssueInput): Promise<TrustedSignerCapabilityRecord> {
    await this.#awaitReady();
    return this.#coordinator.issue({
      ...input,
      signerOrigin: this.#signerOrigin,
      extensionId: this.#extensionId,
    });
  }

  async recoverCompleted(input: CoordinatorRecoverInput) {
    await this.#awaitReady();
    return this.#coordinator.recoverCompleted(input);
  }

  async acknowledgeCompletedHandoff(input: CoordinatorHandoffInput) {
    await this.#awaitReady();
    return this.#coordinator.acknowledgeCompletedHandoff(input);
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

  #normalizeSender(
    message: TrustedSignerExternalMessage,
    record: TrustedSignerCapabilityRecord,
    sender: chrome.runtime.MessageSender,
  ): TrustedSignerDocumentIdentity {
    const expectedDocumentId =
      record.phase === 'pending' ? undefined : record.signerDocument.documentId;
    try {
      return normalizeTrustedSignerSender(senderInput(sender), {
        signerOrigin: this.#signerOrigin,
        tabId: record.expectedSignerTabId,
        extensionId: this.#extensionId,
        capability: message.capability,
        ...(expectedDocumentId === undefined ? {} : { documentId: expectedDocumentId }),
      });
    } catch {
      throw new TrustedSignerRoutingError('UNTRUSTED_SENDER');
    }
  }

  async #handleHello(
    message: Extract<TrustedSignerExternalMessage, { type: 'TRUSTED_SIGNER_HELLO' }>,
    sender: chrome.runtime.MessageSender,
  ): Promise<TrustedSignerExternalResponse> {
    const current = await this.#requiredRecord(message.capability);
    const signerDocument = this.#normalizeSender(message, current, sender);
    if (current.phase === 'claimed') return this.#releaseClaimedRequest(current);
    if (current.phase !== 'pending') {
      throw new TrustedSignerRoutingError('TRANSITION_REJECTED');
    }
    try {
      const claimed = await this.#coordinator.claim({
        capability: message.capability,
        claimId: this.#createClaimId(),
        signerDocument,
        nowMs: this.#now(),
      });
      return this.#releaseClaimedRequest(claimed);
    } catch (error) {
      if (error instanceof TrustedSignerSessionPersistenceError) throw error;
      // A simultaneous HELLO may have persisted the one permitted claim first.
      // Recover only that exact document's already-persisted response.
      const recovered = await this.#requiredRecord(message.capability);
      this.#normalizeSender(message, recovered, sender);
      if (recovered.phase === 'claimed') return this.#releaseClaimedRequest(recovered);
      throw error;
    }
  }

  async #handlePromptStarted(
    message: Extract<TrustedSignerExternalMessage, { type: 'TRUSTED_SIGNER_PROMPT_STARTED' }>,
    sender: chrome.runtime.MessageSender,
  ): Promise<TrustedSignerExternalResponse> {
    const record = await this.#requiredRecord(message.capability);
    const signerDocument = this.#normalizeSender(message, record, sender);
    const next = await this.#coordinator.markPromptStarted({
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
    return promptStartedAck(next);
  }

  async #handleComplete(
    message: Extract<TrustedSignerExternalMessage, { type: 'TRUSTED_SIGNER_COMPLETE' }>,
    sender: chrome.runtime.MessageSender,
  ): Promise<TrustedSignerExternalResponse> {
    const record = await this.#requiredRecord(message.capability);
    const signerDocument = this.#normalizeSender(message, record, sender);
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
    const signerDocument = this.#normalizeSender(message, record, sender);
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
      case 'TRUSTED_SIGNER_HELLO':
        return this.#handleHello(message, sender);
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
  const runtime = new TrustedSignerRuntime({
    signerOrigin,
    extensionId: input.extensionId,
    store: new TrustedSignerSessionStore(input.storageSession),
    storageSession: input.storageSession,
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
