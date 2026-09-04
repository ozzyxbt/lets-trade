const TRUSTED_SIGNER_RESUME_PATH = '/extension-wallet/v1/resume/' as const;

type SignerStartModule = Readonly<{
  startSignerApp(input: {
    bootstrapDocumentGuard: BootstrapDocumentGuard;
    capturedHash: string;
    signerOrigin: string;
  }): Promise<void>;
}>;

type BootstrapDocumentGuard = Readonly<{
  documentIdentity: object;
  isInvalidated(): boolean;
}>;

function showBootstrapFailure(): void {
  document.documentElement.dataset.signerState = 'unavailable';
  const status = document.querySelector<HTMLElement>('#desk-signer-status');
  if (status !== null) {
    status.textContent = 'This one-time Desk request is unavailable. Return to Desk Swap.';
  }
}

let bootstrapDocumentInvalidated = false;
let bootstrapLifecycleGuardsInstalled = false;
const bootstrapDocumentIdentity = globalThis.document;
const invalidateBootstrapDocument = (): void => {
  bootstrapDocumentInvalidated = true;
};
const bootstrapDocumentGuard = Object.freeze({
  documentIdentity: bootstrapDocumentIdentity,
  isInvalidated: () => bootstrapDocumentInvalidated,
});
try {
  globalThis.addEventListener('pagehide', invalidateBootstrapDocument);
  globalThis.addEventListener('blur', invalidateBootstrapDocument);
  globalThis.addEventListener('pageshow', (event) => {
    if ('persisted' in event && event.persisted === true) invalidateBootstrapDocument();
  });
  bootstrapDocumentIdentity.addEventListener('visibilitychange', () => {
    if (bootstrapDocumentIdentity.visibilityState !== 'visible') invalidateBootstrapDocument();
  });
  bootstrapDocumentIdentity.addEventListener('freeze', invalidateBootstrapDocument);
  bootstrapLifecycleGuardsInstalled = true;
} catch {
  invalidateBootstrapDocument();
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
  !bootstrapLifecycleGuardsInstalled ||
  bootstrapDocumentGuard.isInvalidated() ||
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
        bootstrapDocumentGuard,
        capturedHash,
        signerOrigin: globalThis.location.origin,
      }),
    )
    .catch(() => {
      showBootstrapFailure();
    });
}
