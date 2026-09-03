import {
  TRUSTED_SIGNER_PROTOCOL,
  TRUSTED_SIGNER_PROTOCOL_VERSION,
  TRUSTED_SIGNER_RESUME_PATH,
  TrustedSignerPromptStartedAckSchema,
  type TrustedSignerPromptAuthorizationReceipt,
  type TrustedSignerRequest,
} from '@desk/wallet-transport';

export type ExternalMessageSender = (extensionId: string, message: unknown) => Promise<unknown>;

export type TrustedSignerDocumentScope = Readonly<{
  document: Readonly<{
    visibilityState: string;
    hasFocus(): boolean;
    addEventListener(type: string, listener: (event: Event) => void): void;
  }>;
  history: Readonly<{ state: unknown }>;
  location: Readonly<{
    hash: string;
    href: string;
    origin: string;
    pathname: string;
    search: string;
  }>;
  opener: unknown;
  self: unknown;
  top: unknown;
  addEventListener(type: string, listener: (event: Event) => void): void;
}>;

export type TrustedSignerBootstrapDocumentGuard = Readonly<{
  documentIdentity: object;
  isInvalidated(): boolean;
}>;

export type TrustedSignerProviderCommand =
  | Readonly<{
      operation: 'signMessage';
      expectedAddress: string;
      messageBase64: string;
    }>
  | Readonly<{
      operation: 'signTransaction';
      expectedAddress: string;
      transactionBase64: string;
      transactionKind: 'legacy' | 'versioned';
    }>;

declare const trustedSignerProviderPermitBrand: unique symbol;
declare const trustedSignerDocumentWitnessBrand: unique symbol;

/**
 * An identity-only authority. Its data lives in a module-private WeakMap, so a
 * structurally similar value cannot authorize a provider call.
 */
export type TrustedSignerProviderPermit = Readonly<{
  readonly [trustedSignerProviderPermitBrand]: true;
}>;

export type TrustedSignerDocumentWitness = Readonly<{
  readonly [trustedSignerDocumentWitnessBrand]: true;
}>;

export type TrustedSignerPromptAuthority = Readonly<{
  capability: string;
  claimId: string;
  claimValidatedAtMs: number;
  claimedRevision: 2;
  extensionId: string;
  request: TrustedSignerRequest;
  sendExternal: ExternalMessageSender;
  documentWitness: TrustedSignerDocumentWitness;
  now?: () => number;
}>;

type TrustedSignerProviderPermitState = Readonly<{
  acknowledgementReceivedAtMs: number;
  command: TrustedSignerProviderCommand;
  documentWitness: TrustedSignerDocumentWitness;
  now: () => number;
  receipt: TrustedSignerPromptAuthorizationReceipt;
  requestExpiresAtMs: number;
}>;

type TrustedSignerDocumentWitnessState = Readonly<{
  bootstrapGuard: TrustedSignerBootstrapDocumentGuard;
  documentIdentity: object;
  documentScope: TrustedSignerDocumentScope;
  signerOrigin: string;
}>;

const PROVIDER_PERMITS = new WeakMap<object, TrustedSignerProviderPermitState>();
const DOCUMENT_WITNESSES = new WeakMap<object, TrustedSignerDocumentWitnessState>();
const GUARDED_DOCUMENTS = new WeakSet<object>();
const INVALIDATED_DOCUMENTS = new WeakSet<object>();

function unavailable(): Error {
  return new Error('Trusted signer request unavailable');
}

function defaultDocumentScope(): TrustedSignerDocumentScope {
  return globalThis as unknown as TrustedSignerDocumentScope;
}

function installLifecycleGuards(scope: TrustedSignerDocumentScope): void {
  const documentIdentity = scope.document;
  if (GUARDED_DOCUMENTS.has(documentIdentity)) return;
  GUARDED_DOCUMENTS.add(documentIdentity);
  const invalidate = (): void => {
    INVALIDATED_DOCUMENTS.add(documentIdentity);
  };
  try {
    scope.addEventListener('pagehide', invalidate);
    scope.addEventListener('blur', invalidate);
    scope.addEventListener('pageshow', (event) => {
      if ('persisted' in event && event.persisted === true) invalidate();
    });
    scope.document.addEventListener('visibilitychange', () => {
      if (scope.document.visibilityState !== 'visible') invalidate();
    });
    scope.document.addEventListener('freeze', invalidate);
  } catch {
    invalidate();
    throw unavailable();
  }
}

function cleanDocumentIdentity(scope: TrustedSignerDocumentScope, signerOrigin: string): object {
  try {
    installLifecycleGuards(scope);
    if (
      typeof scope.document !== 'object' ||
      scope.document === null ||
      INVALIDATED_DOCUMENTS.has(scope.document) ||
      scope.self !== scope.top ||
      scope.opener !== null ||
      scope.location.origin !== signerOrigin ||
      scope.location.pathname !== TRUSTED_SIGNER_RESUME_PATH ||
      scope.location.search !== '' ||
      scope.location.hash !== '' ||
      scope.location.href !== `${signerOrigin}${TRUSTED_SIGNER_RESUME_PATH}` ||
      scope.history.state !== null ||
      scope.document.visibilityState !== 'visible' ||
      scope.document.hasFocus() !== true
    ) {
      throw unavailable();
    }
    return scope.document;
  } catch {
    throw unavailable();
  }
}

function requireCurrentBootstrapGuard(
  guard: TrustedSignerBootstrapDocumentGuard,
  documentIdentity: object,
): void {
  try {
    if (
      !Object.isFrozen(guard) ||
      guard.documentIdentity !== documentIdentity ||
      guard.isInvalidated() !== false
    ) {
      throw unavailable();
    }
  } catch {
    throw unavailable();
  }
}

export function captureTrustedSignerDocumentWitness(input: {
  bootstrapGuard: TrustedSignerBootstrapDocumentGuard;
  signerOrigin: string;
  documentScope?: TrustedSignerDocumentScope;
}): TrustedSignerDocumentWitness {
  const documentScope = input.documentScope ?? defaultDocumentScope();
  const documentIdentity = cleanDocumentIdentity(documentScope, input.signerOrigin);
  requireCurrentBootstrapGuard(input.bootstrapGuard, documentIdentity);
  const witness = Object.freeze({}) as TrustedSignerDocumentWitness;
  DOCUMENT_WITNESSES.set(witness, {
    bootstrapGuard: input.bootstrapGuard,
    documentIdentity,
    documentScope,
    signerOrigin: input.signerOrigin,
  });
  return witness;
}

function requireCurrentDocumentWitness(
  witness: TrustedSignerDocumentWitness,
): TrustedSignerDocumentWitnessState {
  if ((typeof witness !== 'object' && typeof witness !== 'function') || witness === null) {
    throw unavailable();
  }
  const state = DOCUMENT_WITNESSES.get(witness);
  if (
    state === undefined ||
    cleanDocumentIdentity(state.documentScope, state.signerOrigin) !== state.documentIdentity
  ) {
    throw unavailable();
  }
  requireCurrentBootstrapGuard(state.bootstrapGuard, state.documentIdentity);
  return state;
}

function exactNow(now: () => number): number {
  let value: number;
  try {
    value = now();
  } catch {
    throw unavailable();
  }
  if (!Number.isSafeInteger(value) || value < 0) throw unavailable();
  return value;
}

function providerCommand(request: TrustedSignerRequest): TrustedSignerProviderCommand {
  switch (request.body.operation) {
    case 'connect':
      throw unavailable();
    case 'signMessage':
      return Object.freeze({
        operation: request.body.operation,
        expectedAddress: request.body.expectedAddress,
        messageBase64: request.body.messageBase64,
      });
    case 'signTransaction':
      return Object.freeze({
        operation: request.body.operation,
        expectedAddress: request.body.expectedAddress,
        transactionBase64: request.body.transactionBase64,
        transactionKind: request.body.transactionKind,
      });
  }
}

function createProviderPermit(
  state: TrustedSignerProviderPermitState,
): TrustedSignerProviderPermit {
  const permit = Object.freeze({}) as TrustedSignerProviderPermit;
  PROVIDER_PERMITS.set(permit, state);
  return permit;
}

/**
 * Captures the exact claimed authority in a closure and admits exactly one
 * PROMPT_STARTED attempt. Losing the ACK is intentionally terminal for this
 * document: retrying could create a second wallet prompt after a durable burn.
 */
export function createTrustedSignerProviderPromptRequester(
  authority: TrustedSignerPromptAuthority,
): () => Promise<TrustedSignerProviderPermit> {
  requireCurrentDocumentWitness(authority.documentWitness);
  let available = true;
  return async () => {
    if (!available) throw unavailable();
    available = false;

    const now = authority.now ?? Date.now;
    const request = authority.request;
    requireCurrentDocumentWitness(authority.documentWitness);
    const sentAtMs = exactNow(now);
    if (
      authority.claimedRevision !== 2 ||
      request.body.operation === 'connect' ||
      sentAtMs < authority.claimValidatedAtMs ||
      sentAtMs < request.body.issuedAtMs ||
      sentAtMs >= request.body.expiresAtMs
    ) {
      throw unavailable();
    }

    let responsePromise: Promise<unknown>;
    try {
      // No awaited work may occur between the document/deadline proof above and
      // dispatching the one permitted prompt-start message.
      responsePromise = authority.sendExternal(authority.extensionId, {
        protocol: TRUSTED_SIGNER_PROTOCOL,
        version: TRUSTED_SIGNER_PROTOCOL_VERSION,
        type: 'TRUSTED_SIGNER_PROMPT_STARTED',
        capability: authority.capability,
        requestId: request.body.requestId,
        requestDigestHex: request.requestDigestHex,
        claimId: authority.claimId,
        expectedRevision: 2,
      });
    } catch {
      throw unavailable();
    }
    let rawResponse: unknown;
    try {
      rawResponse = await responsePromise;
    } catch {
      throw unavailable();
    }

    requireCurrentDocumentWitness(authority.documentWitness);
    const acknowledgementReceivedAtMs = exactNow(now);
    const parsed = TrustedSignerPromptStartedAckSchema.safeParse(rawResponse);
    if (!parsed.success) throw unavailable();
    const acknowledgement = parsed.data;
    const receipt = acknowledgement.receipt;
    if (
      acknowledgement.capability !== authority.capability ||
      acknowledgement.claimId !== authority.claimId ||
      acknowledgement.requestId !== request.body.requestId ||
      acknowledgement.requestDigestHex !== request.requestDigestHex ||
      acknowledgement.revision !== 3 ||
      receipt.promptStartedAtMs < sentAtMs ||
      receipt.authorizedAtMs < receipt.promptStartedAtMs ||
      receipt.authorizedAtMs > acknowledgementReceivedAtMs ||
      acknowledgementReceivedAtMs >= receipt.providerExpiresAtMs ||
      receipt.providerExpiresAtMs > request.body.expiresAtMs
    ) {
      throw unavailable();
    }

    return createProviderPermit({
      acknowledgementReceivedAtMs,
      command: providerCommand(request),
      documentWitness: authority.documentWitness,
      now,
      receipt: Object.freeze({ ...receipt }),
      requestExpiresAtMs: request.body.expiresAtMs,
    });
  };
}

/**
 * Burns the opaque permit before checking or invoking anything. This function
 * is deliberately synchronous: after the final document/deadline checks it
 * enters the provider callback in the same JavaScript stack, with no await or
 * microtask gap in which the page can change.
 */
export function invokeWithTrustedSignerProviderPermit<Result>(
  permit: TrustedSignerProviderPermit,
  invokeProvider: (command: TrustedSignerProviderCommand) => Result,
): Result {
  if ((typeof permit !== 'object' && typeof permit !== 'function') || permit === null) {
    throw unavailable();
  }
  const state = PROVIDER_PERMITS.get(permit);
  if (state === undefined) throw unavailable();
  PROVIDER_PERMITS.delete(permit);

  requireCurrentDocumentWitness(state.documentWitness);
  const nowMs = exactNow(state.now);
  if (
    nowMs < state.acknowledgementReceivedAtMs ||
    nowMs < state.receipt.authorizedAtMs ||
    nowMs >= state.receipt.providerExpiresAtMs ||
    nowMs >= state.requestExpiresAtMs
  ) {
    throw unavailable();
  }
  return invokeProvider(state.command);
}
