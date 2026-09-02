import './style.css';

import { resumeTrustedSignerRequest } from './signer-client';
import { renderClaimedDisabled, renderUnavailable } from './view';

export async function startSignerApp(input: {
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
    const metadata = await resumeTrustedSignerRequest(input);
    renderClaimedDisabled(metadata);
  } catch {
    renderUnavailable();
  }
}
