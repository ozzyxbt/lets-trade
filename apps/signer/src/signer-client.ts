import {
  parseTrustedSignerResumeFragment,
  TRUSTED_SIGNER_PROTOCOL,
  TRUSTED_SIGNER_PROTOCOL_VERSION,
  TrustedSignerExternalResponseSchema,
  trustedSignerResumeDigest,
  validateTrustedSignerRequest,
  type TrustedSignerRequest,
} from '@desk/wallet-transport';

export type ExternalMessageSender = (extensionId: string, message: unknown) => Promise<unknown>;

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

const EXTERNAL_MESSAGE_TIMEOUT_MS = 10_000;

function unavailable(): Error {
  return new Error('Trusted signer request unavailable');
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
 * Callback-form web messaging preserves the extension's Chrome 106 floor.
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
  capturedHash: string;
  signerOrigin: string;
  nowMs?: number;
  sendExternal?: ExternalMessageSender;
}): Promise<SafeClaimedRequestMetadata> {
  const resume = parseTrustedSignerResumeFragment(input.capturedHash);
  const sendExternal = input.sendExternal ?? createChromeExternalMessageSender();
  const rawResponse = await sendExternal(resume.extensionId, {
    protocol: TRUSTED_SIGNER_PROTOCOL,
    version: TRUSTED_SIGNER_PROTOCOL_VERSION,
    type: 'TRUSTED_SIGNER_RESUME',
    resumeDigestHex: resume.resumeDigestHex,
  });

  const response = TrustedSignerExternalResponseSchema.safeParse(rawResponse);
  if (!response.success || response.data.type !== 'TRUSTED_SIGNER_CLAIMED') {
    throw unavailable();
  }

  let request: TrustedSignerRequest;
  try {
    request = await validateTrustedSignerRequest(response.data.request, {
      nowMs: input.nowMs ?? Date.now(),
      signerOrigin: input.signerOrigin,
      extensionId: resume.extensionId,
      ...(isDevelopmentLoopback(input.signerOrigin) ? { allowDevelopmentLoopback: true } : {}),
    });
  } catch {
    throw unavailable();
  }

  if (
    response.data.capability !== request.body.capability ||
    (await trustedSignerResumeDigest(request.body.capability)) !== resume.resumeDigestHex ||
    request.requestDigestHex !== response.data.request.requestDigestHex
  ) {
    throw unavailable();
  }

  return Object.freeze({
    operation: request.body.operation,
    reviewAction: request.body.reviewAction,
    chain: request.body.context.chain,
    expectedAddress: request.body.expectedAddress,
    targetMint: request.body.context.targetMint,
    expiresAtMs: request.body.expiresAtMs,
  });
}
