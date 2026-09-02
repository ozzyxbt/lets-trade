import type { SafeClaimedRequestMetadata } from './signer-client';

function requiredElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (element === null) throw new Error('Signer view unavailable');
  return element;
}

function operationLabel(operation: SafeClaimedRequestMetadata['operation']): string {
  switch (operation) {
    case 'connect':
      return 'Wallet confirmation';
    case 'signMessage':
      return 'Message review';
    case 'signTransaction':
      return 'Transaction review';
  }
}

export function renderUnavailable(): void {
  document.documentElement.dataset.signerState = 'unavailable';
  const status = document.getElementById('desk-signer-status');
  if (status !== null) {
    status.textContent = 'This one-time Desk request is unavailable. Return to Desk Swap.';
  }
}

export function renderClaimedDisabled(metadata: SafeClaimedRequestMetadata): void {
  requiredElement('desk-signer-operation').textContent = operationLabel(metadata.operation);
  requiredElement('desk-signer-review').textContent = metadata.reviewAction;
  requiredElement('desk-signer-chain').textContent = metadata.chain;
  requiredElement('desk-signer-address').textContent =
    metadata.expectedAddress ?? 'Not established';
  requiredElement('desk-signer-target').textContent = metadata.targetMint;
  requiredElement('desk-signer-expiry').textContent = new Date(metadata.expiresAtMs).toISOString();
  const details = requiredElement('desk-signer-metadata');
  details.hidden = false;
  requiredElement('desk-signer-status').textContent =
    'The exact Desk request was verified. Wallet access remains disabled in this build.';
  document.documentElement.dataset.signerState = 'claimed-disabled';
}
