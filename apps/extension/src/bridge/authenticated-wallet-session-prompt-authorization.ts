import {
  TrustedSignerDocumentIdentitySchema,
  TrustedSignerRequestSchema,
  type TrustedSignerDocumentIdentity,
  type TrustedSignerRequest,
} from '@desk/wallet-transport';

import {
  AuthenticatedDocumentBindingSchema,
  type AuthenticatedDocumentBinding,
} from './authenticated-document';
import {
  AuthenticatedWalletSessionRecordSchema,
  type AuthenticatedWalletSessionCoordinator,
  type AuthenticatedWalletSessionPrelaunchSnapshot,
  type UseClaimedAuthenticatedWalletSessionRecord,
} from './authenticated-wallet-session';
import { WalletContextBindingSchema, type WalletContextBinding } from './wallet-session';

const INVALID_CORRELATION_MESSAGE = 'Authenticated wallet prompt correlation is invalid';

export type ClaimAuthenticatedWalletPromptUseInput = Readonly<{
  session: AuthenticatedWalletSessionPrelaunchSnapshot;
  request: TrustedSignerRequest;
  claimId: string;
  signerDocument: TrustedSignerDocumentIdentity;
  expectedSignerTabId: number;
  nowMs: number;
}>;

export type AuthenticatedWalletPromptUseSessions = Pick<
  AuthenticatedWalletSessionCoordinator,
  'claimProviderPromptUseForAuthorization'
>;

export type AuthenticatedWalletPromptUseAuthorization = Readonly<{
  record: UseClaimedAuthenticatedWalletSessionRecord;
  persistedAtMs: number;
}>;

function invalidCorrelation(): Error {
  return new Error(INVALID_CORRELATION_MESSAGE);
}

function isNonnegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === 'number' && value >= 0;
}

function sameBinding(left: WalletContextBinding, right: WalletContextBinding): boolean {
  return (
    left.tabId === right.tabId &&
    left.origin === right.origin &&
    left.routeKey === right.routeKey &&
    left.targetMint === right.targetMint &&
    left.chain === right.chain
  );
}

function sameAuthenticatedDocument(
  left: AuthenticatedDocumentBinding,
  right: AuthenticatedDocumentBinding,
): boolean {
  return left.documentId === right.documentId && left.documentEpoch === right.documentEpoch;
}

function sameSignerDocument(
  left: TrustedSignerDocumentIdentity,
  right: TrustedSignerDocumentIdentity,
): boolean {
  return (
    left.origin === right.origin &&
    left.pathname === right.pathname &&
    left.tabId === right.tabId &&
    left.documentId === right.documentId &&
    left.frameId === right.frameId &&
    left.documentLifecycle === right.documentLifecycle
  );
}

function sameRequestContext(
  left: TrustedSignerRequest['body']['context'],
  right: TrustedSignerRequest['body']['context'],
): boolean {
  return (
    left.extensionId === right.extensionId &&
    left.signerOrigin === right.signerOrigin &&
    left.signerPath === right.signerPath &&
    left.marketplaceOrigin === right.marketplaceOrigin &&
    left.marketplaceRouteKey === right.marketplaceRouteKey &&
    left.marketplaceDocumentId === right.marketplaceDocumentId &&
    left.targetMint === right.targetMint &&
    left.chain === right.chain
  );
}

/**
 * Dormant, provider-free correlation between one exact reviewed signer request
 * and the wallet session that passed the prelaunch proof gate. This return value
 * is not provider authority: a future caller must still complete the transport
 * coordinator's exact claimed-record CAS before allowing a provider prompt.
 *
 * Call this while holding the outer workflow lock, after current workflow and
 * request validation but before the final browser proof. The session transition
 * is an irreversible durable burn; a later browser, expiry, or capability-CAS
 * failure must leave it consumed and fail closed.
 */
export async function claimAuthenticatedWalletPromptUse(
  sessions: AuthenticatedWalletPromptUseSessions,
  input: ClaimAuthenticatedWalletPromptUseInput,
): Promise<AuthenticatedWalletPromptUseAuthorization> {
  const rawSession = input?.session;
  const signerDocument = TrustedSignerDocumentIdentitySchema.safeParse(input?.signerDocument);
  const request = TrustedSignerRequestSchema.safeParse(input?.request);
  const binding = WalletContextBindingSchema.safeParse(rawSession?.binding);
  const authenticatedDocument = AuthenticatedDocumentBindingSchema.safeParse(
    rawSession?.authenticatedDocument,
  );
  if (
    rawSession === null ||
    typeof rawSession !== 'object' ||
    rawSession.revision !== 1 ||
    !isNonnegativeSafeInteger(rawSession.prelaunchVerifiedAtMs) ||
    !isNonnegativeSafeInteger(rawSession.sessionExpiresAtMs) ||
    !isNonnegativeSafeInteger(input?.expectedSignerTabId) ||
    !isNonnegativeSafeInteger(input?.nowMs) ||
    rawSession.prelaunchVerifiedAtMs > input.nowMs ||
    input.nowMs >= rawSession.sessionExpiresAtMs ||
    !signerDocument.success ||
    signerDocument.data.tabId !== input.expectedSignerTabId ||
    !request.success ||
    !binding.success ||
    !authenticatedDocument.success
  ) {
    throw invalidCorrelation();
  }

  const session = Object.freeze({
    confirmationId: rawSession.confirmationId,
    revision: rawSession.revision,
    address: rawSession.address,
    sidePanelDocumentId: rawSession.sidePanelDocumentId,
    binding: Object.freeze(binding.data),
    authenticatedDocument: Object.freeze(authenticatedDocument.data),
    prelaunchVerifiedAtMs: rawSession.prelaunchVerifiedAtMs,
    sessionExpiresAtMs: rawSession.sessionExpiresAtMs,
  });
  const capturedRequest = request.data;
  if (capturedRequest.body.operation === 'connect') {
    throw invalidCorrelation();
  }
  if (
    capturedRequest.body.issuedAtMs < session.prelaunchVerifiedAtMs ||
    capturedRequest.body.expiresAtMs > session.sessionExpiresAtMs
  ) {
    throw invalidCorrelation();
  }
  const capturedClaimId = input.claimId;
  const capturedSignerDocument = signerDocument.data;
  const capturedExpectedSignerTabId = input.expectedSignerTabId;
  const capturedNowMs = input.nowMs;

  let rawAuthorization: unknown;
  try {
    rawAuthorization = await sessions.claimProviderPromptUseForAuthorization({
      confirmationId: session.confirmationId,
      expectedAddress: session.address,
      binding: session.binding,
      authenticatedDocument: session.authenticatedDocument,
      sidePanelDocumentId: session.sidePanelDocumentId,
      prelaunchVerifiedAtMs: session.prelaunchVerifiedAtMs,
      request: capturedRequest,
      claimId: capturedClaimId,
      signerDocument: capturedSignerDocument,
      nowMs: capturedNowMs,
    });
  } catch {
    throw invalidCorrelation();
  }
  let rawRecord: unknown;
  let persistedAtMs: unknown;
  try {
    if (
      typeof rawAuthorization !== 'object' ||
      rawAuthorization === null ||
      Object.keys(rawAuthorization).sort().join(',') !== 'persistedAtMs,record'
    ) {
      throw invalidCorrelation();
    }
    const authorization = rawAuthorization as Record<string, unknown>;
    rawRecord = authorization.record;
    persistedAtMs = authorization.persistedAtMs;
  } catch {
    throw invalidCorrelation();
  }
  const parsedNext = AuthenticatedWalletSessionRecordSchema.safeParse(rawRecord);
  const expectedPayloadDigestHex = capturedRequest.body.payloadDigestHex;
  if (
    !parsedNext.success ||
    parsedNext.data.phase !== 'use_claimed' ||
    parsedNext.data.revision !== 2 ||
    parsedNext.data.previousRevision !== session.revision ||
    parsedNext.data.previousPhase !== 'active' ||
    parsedNext.data.transcript.confirmationId !== session.confirmationId ||
    parsedNext.data.transcript.expectedAddress !== session.address ||
    parsedNext.data.transcript.sidePanelDocumentId !== session.sidePanelDocumentId ||
    !sameBinding(parsedNext.data.transcript.binding, session.binding) ||
    !sameAuthenticatedDocument(
      parsedNext.data.transcript.authenticatedDocument,
      session.authenticatedDocument,
    ) ||
    parsedNext.data.transcript.sessionExpiresAtMs !== session.sessionExpiresAtMs ||
    parsedNext.data.useClaim.requestId !== capturedRequest.body.requestId ||
    parsedNext.data.useClaim.requestDigestHex !== capturedRequest.requestDigestHex ||
    parsedNext.data.useClaim.operation !== capturedRequest.body.operation ||
    parsedNext.data.useClaim.reviewAction !== capturedRequest.body.reviewAction ||
    parsedNext.data.useClaim.payloadDigestHex !== expectedPayloadDigestHex ||
    parsedNext.data.useClaim.prelaunchVerifiedAtMs !== session.prelaunchVerifiedAtMs ||
    parsedNext.data.useClaim.requestIssuedAtMs !== capturedRequest.body.issuedAtMs ||
    parsedNext.data.useClaim.requestExpiresAtMs !== capturedRequest.body.expiresAtMs ||
    !sameRequestContext(parsedNext.data.useClaim.requestContext, capturedRequest.body.context) ||
    !sameSignerDocument(parsedNext.data.useClaim.signerDocument, capturedSignerDocument) ||
    parsedNext.data.useClaim.signerDocument.tabId !== capturedExpectedSignerTabId ||
    parsedNext.data.useClaim.claimedAtMs < capturedNowMs ||
    !isNonnegativeSafeInteger(persistedAtMs) ||
    persistedAtMs < parsedNext.data.useClaim.claimedAtMs ||
    persistedAtMs >= capturedRequest.body.expiresAtMs ||
    persistedAtMs >= session.sessionExpiresAtMs
  ) {
    throw invalidCorrelation();
  }
  return Object.freeze({ record: parsedNext.data, persistedAtMs });
}
