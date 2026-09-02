const TRUSTED_SIGNER_RESUME_PATH = '/extension-wallet/v1/resume/' as const;

type SignerStartModule = Readonly<{
  startSignerApp(input: { capturedHash: string; signerOrigin: string }): Promise<void>;
}>;

function showBootstrapFailure(): void {
  document.documentElement.dataset.signerState = 'unavailable';
  const status = document.querySelector<HTMLElement>('#desk-signer-status');
  if (status !== null) {
    status.textContent = 'This one-time Desk request is unavailable. Return to Desk Swap.';
  }
}

// This second-document entry intentionally has no static imports. Capture its
// capability-derived one-time resume fragment, scrub synchronously, verify the
// clean URL, and only then load code capable of external runtime messaging.
const capturedHash = globalThis.location.hash;
const capturedHref = globalThis.location.href;
const originalPathname = globalThis.location.pathname;
const originalSearch = globalThis.location.search;
const canonicalResumeHref = `${globalThis.location.origin}${TRUSTED_SIGNER_RESUME_PATH}${capturedHash}`;

let fragmentScrubbed = false;
try {
  globalThis.history.replaceState(null, '', TRUSTED_SIGNER_RESUME_PATH);
  fragmentScrubbed =
    globalThis.location.pathname === TRUSTED_SIGNER_RESUME_PATH &&
    globalThis.location.search === '' &&
    globalThis.location.hash === '' &&
    globalThis.history.state === null;
} catch {
  fragmentScrubbed = false;
}

if (
  !fragmentScrubbed ||
  capturedHref !== canonicalResumeHref ||
  originalPathname !== TRUSTED_SIGNER_RESUME_PATH ||
  originalSearch !== ''
) {
  showBootstrapFailure();
} else {
  void import('./main')
    .then((module: SignerStartModule) =>
      module.startSignerApp({
        capturedHash,
        signerOrigin: globalThis.location.origin,
      }),
    )
    .catch(() => {
      showBootstrapFailure();
    });
}
