const TRUSTED_SIGNER_PATH = '/extension-wallet/v1/' as const;
const TRUSTED_SIGNER_RESUME_PATH = '/extension-wallet/v1/resume/' as const;
const CANONICAL_LAUNCH_FRAGMENT = /^#extension=([a-p]{32})&capability=([A-Za-z0-9_-]{43})$/u;
const EXTERNAL_MESSAGE_TIMEOUT_MS = 10_000;

type ChromeRuntimeLastError = Readonly<{ message?: string }>;

type ChromeRuntimeForWebPage = Readonly<{
  lastError?: ChromeRuntimeLastError;
  sendMessage(extensionId: string, message: unknown, callback: (response: unknown) => void): void;
}>;

type ChromeWebPageGlobal = typeof globalThis &
  Readonly<{
    chrome?: Readonly<{ runtime?: ChromeRuntimeForWebPage }>;
  }>;

function showLaunchFailure(): void {
  document.documentElement.dataset.signerState = 'unavailable';
  const status = document.querySelector<HTMLElement>('#desk-launch-status');
  if (status !== null) {
    status.textContent = 'This one-time Desk request is unavailable. Return to Desk Swap.';
  }
}

function scrubFailedLaunch(): void {
  try {
    globalThis.history.replaceState(null, '', TRUSTED_SIGNER_PATH);
  } catch {
    // The page remains inert even if the browser refuses the best-effort scrub.
  }
  showLaunchFailure();
}

function bytesToLowerHex(bytes: Uint8Array): string {
  let result = '';
  for (const byte of bytes) result += byte.toString(16).padStart(2, '0');
  return result;
}

function redeemSecretFragment(input: {
  extensionId: string;
  capability: string;
  resumeDigestHex: string;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const runtime = (globalThis as ChromeWebPageGlobal).chrome?.runtime;
    if (runtime === undefined || typeof runtime.sendMessage !== 'function') {
      reject(new Error('Trusted signer request unavailable'));
      return;
    }
    let settled = false;
    const timer = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('Trusted signer request unavailable'));
    }, EXTERNAL_MESSAGE_TIMEOUT_MS);
    try {
      runtime.sendMessage(
        input.extensionId,
        {
          protocol: 'desk-trusted-wallet',
          version: 1,
          type: 'TRUSTED_SIGNER_SECRET_HELLO',
          capability: input.capability,
        },
        (response) => {
          // Chrome requires this getter to be consumed while the callback is
          // active, including callbacks that arrive after our timeout.
          const lastError = runtime.lastError;
          if (settled) return;
          settled = true;
          globalThis.clearTimeout(timer);
          if (lastError !== undefined || typeof response !== 'object' || response === null) {
            reject(new Error('Trusted signer request unavailable'));
            return;
          }
          const ack = response as Readonly<Record<string, unknown>>;
          const exactKeys = [
            'capability',
            'ok',
            'protocol',
            'resumeDigestHex',
            'revision',
            'type',
            'version',
          ];
          if (
            Object.keys(ack).sort().join('\u0000') !== exactKeys.sort().join('\u0000') ||
            ack.protocol !== 'desk-trusted-wallet' ||
            ack.version !== 1 ||
            ack.type !== 'TRUSTED_SIGNER_FRAGMENT_REDEEMED' ||
            ack.ok !== true ||
            ack.capability !== input.capability ||
            ack.resumeDigestHex !== input.resumeDigestHex ||
            ack.revision !== 1
          ) {
            reject(new Error('Trusted signer request unavailable'));
            return;
          }
          resolve();
        },
      );
    } catch {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      reject(new Error('Trusted signer request unavailable'));
    }
  });
}

// This first-document entry intentionally has no imports or provider code. It
// validates and redeems the exact secret-bearing launch, then destroys this
// document with a full navigation carrying only a capability-derived one-time
// resume bearer. That bearer must be consumed before any future provider load.
const capturedHash = globalThis.location.hash;
const capturedHref = globalThis.location.href;
const originalPathname = globalThis.location.pathname;
const originalSearch = globalThis.location.search;
const launch = CANONICAL_LAUNCH_FRAGMENT.exec(capturedHash);
const extensionId = launch?.[1];
const capability = launch?.[2];
const canonicalLaunchHref = `${globalThis.location.origin}${TRUSTED_SIGNER_PATH}${capturedHash}`;

if (
  launch === null ||
  extensionId === undefined ||
  capability === undefined ||
  capturedHref !== canonicalLaunchHref ||
  originalPathname !== TRUSTED_SIGNER_PATH ||
  originalSearch !== ''
) {
  scrubFailedLaunch();
} else {
  void globalThis.crypto.subtle
    .digest('SHA-256', new TextEncoder().encode(capability))
    .then(async (digest) => {
      // Do not complete a stale async handoff after this document changed.
      if (
        globalThis.location.href !== capturedHref ||
        globalThis.location.pathname !== originalPathname ||
        globalThis.location.search !== originalSearch ||
        globalThis.location.hash !== capturedHash
      ) {
        scrubFailedLaunch();
        return;
      }
      const resumeDigestHex = bytesToLowerHex(new Uint8Array(digest));
      await redeemSecretFragment({ extensionId, capability, resumeDigestHex });
      if (
        globalThis.location.href !== capturedHref ||
        globalThis.location.pathname !== originalPathname ||
        globalThis.location.search !== originalSearch ||
        globalThis.location.hash !== capturedHash
      ) {
        scrubFailedLaunch();
        return;
      }
      globalThis.location.replace(
        `${globalThis.location.origin}${TRUSTED_SIGNER_RESUME_PATH}#extension=${extensionId}&resume=${resumeDigestHex}`,
      );
    })
    .catch(() => {
      scrubFailedLaunch();
    });
}
