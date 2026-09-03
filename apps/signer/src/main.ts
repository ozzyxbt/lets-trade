import './style.css';

import { resumeTrustedSignerRequest } from './signer-client';
import type { TrustedSignerBootstrapDocumentGuard } from './provider-authorization';
import { renderClaimedDisabled, renderUnavailable } from './view';

export async function startSignerApp(input: {
  bootstrapDocumentGuard: TrustedSignerBootstrapDocumentGuard;
  capturedHash: string;
  signerOrigin: string;
}): Promise<void> {
  // Bootstrap must already have removed all launch authority from the URL.
  if (
    globalThis.location.pathname !== '/extension-wallet/v1/resume/' ||
    globalThis.location.search !== '' ||
    globalThis.location.hash !== '' ||
    globalThis.history.state !== null
  ) {
    renderUnavailable();
    return;
  }
  try {
    const resumed = await resumeTrustedSignerRequest(input);
    // The dormant UI receives display-safe metadata only. It deliberately does
    // not call resumed.requestProviderPromptPermit until a separately reviewed
    // wallet UI and adapter exist.
    renderClaimedDisabled(resumed.metadata);
  } catch {
    renderUnavailable();
  }
}
