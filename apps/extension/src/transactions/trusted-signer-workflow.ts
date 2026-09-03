import {
  createTrustedSignerRequest,
  parseTrustedSignerOrigin,
  TRUSTED_SIGNER_PATH,
  TRUSTED_SIGNER_PROTOCOL,
  TRUSTED_SIGNER_PROTOCOL_VERSION,
  TrustedSignerExtensionIdSchema,
  TrustedSignerRequestSchema,
  type TrustedSignerRequest,
  type TrustedSignerRequestBody,
} from '@desk/wallet-transport';

import {
  TrustedSignerOuterCorrelationSchema,
  type TrustedSignerHandoffMarketplaceContext,
  type TrustedSignerHandoffOperation,
} from '../bridge/trusted-signer-handoff';
import {
  AuthenticatedDocumentBindingSchema,
  type AuthenticatedDocumentBinding,
} from '../bridge/authenticated-document';
import type {
  ReviewedApiIntentSigningCommand,
  ReviewedOfferSigningCommand,
  ValidatedReviewedMessage,
} from '../bridge/reviewed-message-signing';
import type { ReviewedTransactionCommand } from '../bridge/reviewed-signing';

export type TrustedSignerWorkflowExpectation = Readonly<{
  context: TrustedSignerHandoffMarketplaceContext;
  operation: TrustedSignerHandoffOperation;
}>;

type ReviewedPageBinding = Readonly<{
  origin: string;
  routeKey: string;
  targetMint: string;
  chain: 'solana:localnet' | 'solana:devnet';
}>;

function trustedSignerMarketplaceContext(
  command: ReviewedPageBinding,
  rawDocument: AuthenticatedDocumentBinding,
): TrustedSignerHandoffMarketplaceContext {
  const document = AuthenticatedDocumentBindingSchema.parse(rawDocument);
  return {
    marketplaceOrigin: command.origin,
    marketplaceRouteKey: command.routeKey,
    marketplaceDocumentId: document.documentId,
    targetMint: command.targetMint,
    chain: command.chain,
  };
}

export function transactionTrustedSignerExpectation(
  command: ReviewedTransactionCommand,
  authenticatedDocument: AuthenticatedDocumentBinding,
): TrustedSignerWorkflowExpectation {
  return {
    context: trustedSignerMarketplaceContext(command, authenticatedDocument),
    operation: {
      operation: 'signTransaction',
      expectedAddress: command.address,
      reviewAction: command.review.action,
      transactionBase64: command.transactionBase64,
      transactionKind: command.transactionKind,
    },
  };
}

export function messageTrustedSignerExpectation(
  command: ReviewedOfferSigningCommand | ReviewedApiIntentSigningCommand,
  validated: ValidatedReviewedMessage,
  authenticatedDocument: AuthenticatedDocumentBinding,
): TrustedSignerWorkflowExpectation {
  if (validated.expectedAddress !== command.address || validated.messageBase64.length === 0) {
    throw new Error('Validated reviewed message differs from its signer command');
  }
  return {
    context: trustedSignerMarketplaceContext(command, authenticatedDocument),
    operation: {
      operation: 'signMessage',
      expectedAddress: validated.expectedAddress,
      reviewAction: command.type === 'SIGN_REVIEWED_OFFER' ? 'offer' : 'api_intent',
      messageBase64: validated.messageBase64,
    },
  };
}

function exactJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Immediate pre-navigation confused-deputy boundary. The full request is
 * transient: it is reconstructed from the current parsed outer workflow and
 * must never be persisted, logged, or returned to the side panel.
 */
export async function assertTrustedSignerRequestMatchesWorkflow(input: {
  rawRequest: unknown;
  rawCorrelation: unknown;
  expectation: TrustedSignerWorkflowExpectation;
  signerOrigin: string;
  extensionId: string;
  /** Earliest live provider-request ceiling (for example, wallet-session expiry). */
  requestExpiresAtMs: number;
  resourceExpiresAtMs: number;
}): Promise<TrustedSignerRequest> {
  const request = TrustedSignerRequestSchema.parse(input.rawRequest);
  const correlation = TrustedSignerOuterCorrelationSchema.parse(input.rawCorrelation);
  const signerOrigin = parseTrustedSignerOrigin(input.signerOrigin);
  const extensionId = TrustedSignerExtensionIdSchema.parse(input.extensionId);
  if (
    !Number.isSafeInteger(input.resourceExpiresAtMs) ||
    !Number.isSafeInteger(input.requestExpiresAtMs) ||
    input.requestExpiresAtMs <= request.body.issuedAtMs ||
    input.resourceExpiresAtMs <= request.body.issuedAtMs ||
    request.body.expiresAtMs > input.requestExpiresAtMs ||
    request.body.recoveryExpiresAtMs > input.resourceExpiresAtMs
  ) {
    throw new Error('Trusted signer request exceeds its reviewed resource or provider deadline');
  }
  const common = {
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    requestId: correlation.requestId,
    capability: request.body.capability,
    issuedAtMs: correlation.issuedAtMs,
    expiresAtMs: correlation.expiresAtMs,
    recoveryExpiresAtMs: correlation.recoveryExpiresAtMs,
    context: {
      ...input.expectation.context,
      extensionId,
      signerOrigin,
      signerPath: TRUSTED_SIGNER_PATH,
    },
  } as const;
  let expectedBody: TrustedSignerRequestBody;
  switch (input.expectation.operation.operation) {
    case 'connect':
      expectedBody = {
        ...common,
        operation: 'connect',
        expectedAddress: null,
        reviewAction: 'wallet_discovery',
      };
      break;
    case 'signMessage':
      expectedBody = {
        ...common,
        ...input.expectation.operation,
        payloadDigestHex: correlation.payloadDigestHex ?? '',
      };
      break;
    case 'signTransaction':
      expectedBody = {
        ...common,
        ...input.expectation.operation,
        payloadDigestHex: correlation.payloadDigestHex ?? '',
      };
      break;
  }
  const expected = await createTrustedSignerRequest(expectedBody);
  if (
    !exactJson(request, expected) ||
    request.body.requestId !== correlation.requestId ||
    request.requestDigestHex !== correlation.requestDigestHex ||
    request.body.operation !== correlation.operation ||
    request.body.expectedAddress !== correlation.expectedAddress ||
    (request.body.operation === 'connect' ? null : request.body.payloadDigestHex) !==
      correlation.payloadDigestHex ||
    request.body.issuedAtMs !== correlation.issuedAtMs ||
    request.body.expiresAtMs !== correlation.expiresAtMs ||
    request.body.recoveryExpiresAtMs !== correlation.recoveryExpiresAtMs
  ) {
    throw new Error('Trusted signer request differs from the exact reviewed workflow');
  }
  return request;
}
