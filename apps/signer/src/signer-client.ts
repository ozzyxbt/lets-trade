import {
  parseTrustedSignerResumeFragment,
  TRUSTED_SIGNER_PROTOCOL,
  TRUSTED_SIGNER_PROTOCOL_VERSION,
  TrustedSignerExternalResponseSchema,
  trustedSignerResumeDigest,
  validateTrustedSignerRequest,
  type TrustedSignerRequest,
} from '@desk/wallet-transport';

import {
  captureTrustedSignerDocumentWitness,
  createTrustedSignerProviderPromptRequester,
  type TrustedSignerBootstrapDocumentGuard,
  type ExternalMessageSender,
  type TrustedSignerDocumentScope,
  type TrustedSignerProviderPermit,
} from './provider-authorization';

export type {
  ExternalMessageSender,
  TrustedSignerBootstrapDocumentGuard,
  TrustedSignerDocumentScope,
  TrustedSignerProviderCommand,
  TrustedSignerProviderPermit,
} from './provider-authorization';

type ChromeRuntimeLastError = Readonly<{ message?: string }>;

type ChromeRuntimeForWebPage = Readonly<{
  lastError?: ChromeRuntimeLastError;
  sendMessage(extensionId: string, message: unknown, callback: (response: unknown) => void): void;
}>;

type ChromeWebPageGlobal = typeof globalThis &
  Readonly<{
    chrome?: Readonly<{ runtime?: ChromeRuntimeForWebPage }>;
  }>;

export type SafeClaimedRequestMetadata = Readonly<{
  operation: TrustedSignerRequest['body']['operation'];
  reviewAction: TrustedSignerRequest['body']['reviewAction'];
  chain: TrustedSignerRequest['body']['context']['chain'];
  expectedAddress: string | null;
  targetMint: string;
  expiresAtMs: number;
}>;

export type ResumedTrustedSignerRequest = Readonly<{
  metadata: SafeClaimedRequestMetadata;
  requestProviderPromptPermit: () => Promise<TrustedSignerProviderPermit>;
}>;

const EXTERNAL_MESSAGE_TIMEOUT_MS = 10_000;

function unavailable(): Error {
  return new Error('Trusted signer request unavailable');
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

function isDevelopmentLoopback(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (
      url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      url.port !== '' &&
      url.origin === origin
    );
  } catch {
    return false;
  }
}

/**
 * Callback-form web messaging works on the extension's Chrome 116+ baseline.
 * Promise-form web-page messaging was introduced later and is not assumed.
 */
export function createChromeExternalMessageSender(
  scope: ChromeWebPageGlobal = globalThis as ChromeWebPageGlobal,
): ExternalMessageSender {
  return (extensionId, message) =>
    new Promise((resolve, reject) => {
      const runtime = scope.chrome?.runtime;
      if (runtime === undefined || typeof runtime.sendMessage !== 'function') {
        reject(unavailable());
        return;
      }
      let settled = false;
      const timer = globalThis.setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(unavailable());
      }, EXTERNAL_MESSAGE_TIMEOUT_MS);
      try {
        runtime.sendMessage(extensionId, message, (response) => {
          const lastError = runtime.lastError;
          if (settled) return;
          settled = true;
          globalThis.clearTimeout(timer);
          // Chrome requires lastError to be read inside the callback. Never
          // expose its potentially environment-specific text to UI or logs.
          if (lastError !== undefined) {
            reject(unavailable());
            return;
          }
          resolve(response);
        });
      } catch {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        reject(unavailable());
      }
    });
}

export async function resumeTrustedSignerRequest(input: {
  bootstrapDocumentGuard: TrustedSignerBootstrapDocumentGuard;
  capturedHash: string;
  signerOrigin: string;
  now?: () => number;
  documentScope?: TrustedSignerDocumentScope;
  sendExternal?: ExternalMessageSender;
}): Promise<ResumedTrustedSignerRequest> {
  // Capture the document identity before parsing or the first external await.
  // Any lifecycle transition while RESUME is in flight permanently poisons it.
  const documentWitness = captureTrustedSignerDocumentWitness({
    bootstrapGuard: input.bootstrapDocumentGuard,
    signerOrigin: input.signerOrigin,
    ...(input.documentScope === undefined ? {} : { documentScope: input.documentScope }),
  });
  const now = input.now ?? Date.now;
  const resume = parseTrustedSignerResumeFragment(input.capturedHash);
  const sendExternal = input.sendExternal ?? createChromeExternalMessageSender();
  let rawResponse: unknown;
  try {
    rawResponse = await sendExternal(resume.extensionId, {
      protocol: TRUSTED_SIGNER_PROTOCOL,
      version: TRUSTED_SIGNER_PROTOCOL_VERSION,
      type: 'TRUSTED_SIGNER_RESUME',
      resumeDigestHex: resume.resumeDigestHex,
    });
  } catch {
    throw unavailable();
  }

  const response = TrustedSignerExternalResponseSchema.safeParse(rawResponse);
  if (!response.success || response.data.type !== 'TRUSTED_SIGNER_CLAIMED') {
    throw unavailable();
  }

  const requestValidationAtMs = exactNow(now);
  let request: TrustedSignerRequest;
  try {
    request = await validateTrustedSignerRequest(response.data.request, {
      nowMs: requestValidationAtMs,
      signerOrigin: input.signerOrigin,
      extensionId: resume.extensionId,
      ...(isDevelopmentLoopback(input.signerOrigin) ? { allowDevelopmentLoopback: true } : {}),
    });
  } catch {
    throw unavailable();
  }

  let resumeDigestHex: string;
  try {
    resumeDigestHex = await trustedSignerResumeDigest(request.body.capability);
  } catch {
    throw unavailable();
  }
  const claimValidatedAtMs = exactNow(now);
  if (
    response.data.revision !== 2 ||
    response.data.capability !== request.body.capability ||
    resumeDigestHex !== resume.resumeDigestHex ||
    request.requestDigestHex !== response.data.request.requestDigestHex ||
    claimValidatedAtMs < requestValidationAtMs ||
    claimValidatedAtMs < request.body.issuedAtMs ||
    claimValidatedAtMs >= request.body.expiresAtMs
  ) {
    throw unavailable();
  }

  const metadata = Object.freeze({
    operation: request.body.operation,
    reviewAction: request.body.reviewAction,
    chain: request.body.context.chain,
    expectedAddress: request.body.expectedAddress,
    targetMint: request.body.context.targetMint,
    expiresAtMs: request.body.expiresAtMs,
  });
  const requestProviderPromptPermit = createTrustedSignerProviderPromptRequester({
    capability: response.data.capability,
    claimId: response.data.claimId,
    claimValidatedAtMs,
    claimedRevision: response.data.revision,
    extensionId: resume.extensionId,
    request,
    sendExternal,
    documentWitness,
    now,
  });
  return Object.freeze({ metadata, requestProviderPromptPermit });
}
