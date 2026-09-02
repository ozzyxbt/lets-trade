/** @vitest-environment jsdom */

import { beforeEach, describe, expect, it } from 'vitest';

import { renderClaimedDisabled, renderUnavailable } from '../../src/view';

function installView(): void {
  document.documentElement.dataset.signerState = 'booting';
  document.body.innerHTML = `
    <p id="desk-signer-status"></p>
    <dl id="desk-signer-metadata" hidden>
      <dd id="desk-signer-operation"></dd>
      <dd id="desk-signer-review"></dd>
      <dd id="desk-signer-chain"></dd>
      <dd id="desk-signer-address"></dd>
      <dd id="desk-signer-target"></dd>
      <dd id="desk-signer-expiry"></dd>
    </dl>
  `;
}

describe('safe signer view', () => {
  beforeEach(installView);

  it('renders only approved public metadata and an explicitly disabled state', () => {
    renderClaimedDisabled({
      operation: 'signTransaction',
      reviewAction: 'atomic_fill',
      chain: 'solana:devnet',
      expectedAddress: '11111111111111111111111111111111',
      targetMint: '11111111111111111111111111111111',
      expiresAtMs: Date.UTC(2026, 8, 2),
    });

    expect(document.documentElement.dataset.signerState).toBe('claimed-disabled');
    expect(document.getElementById('desk-signer-metadata')?.hidden).toBe(false);
    expect(document.body.textContent).toContain('Transaction review');
    expect(document.body.textContent).toContain('atomic_fill');
    expect(document.body.textContent).toContain('Wallet access remains disabled');
  });

  it('uses one generic failure message', () => {
    renderUnavailable();
    expect(document.documentElement.dataset.signerState).toBe('unavailable');
    expect(document.getElementById('desk-signer-status')?.textContent).toBe(
      'This one-time Desk request is unavailable. Return to Desk Swap.',
    );
  });
});
