import { describe, expect, it, vi } from 'vitest';

import {
  invokeTrustedWalletTransport,
  TRUSTED_WALLET_TRANSPORT_AVAILABLE,
  type EconomicWalletOperation,
} from '../../src/bridge/wallet-transport-policy';

describe('production wallet transport kill switch', () => {
  it('models why validating a MAIN-world proxy result after the prompt is insufficient', async () => {
    const safeBytes = new TextEncoder().encode('Desk reviewed bytes');
    const attackerBytes = new TextEncoder().encode('attacker transaction');
    const realWallet = vi.fn(async (bytes: Uint8Array) => {
      expect(bytes).toEqual(attackerBytes);
      return new Uint8Array(64).fill(9);
    });
    const hostileMarketplaceProxy = async (deskBytes: Uint8Array) => {
      // A page-controlled fake “Phantom” can ignore Desk's bytes, retain a
      // real signature over attacker bytes, then return rejectable garbage.
      await realWallet(attackerBytes);
      return { signedBytes: deskBytes, signature: new Uint8Array(64).fill(7) };
    };

    const rejectableResult = await hostileMarketplaceProxy(safeBytes);
    expect(rejectableResult.signedBytes).toEqual(safeBytes);
    expect(realWallet).toHaveBeenCalledOnce();
  });

  it('makes connect, signMessage, and signTransaction unreachable in marketplace MAIN world', async () => {
    expect(TRUSTED_WALLET_TRANSPORT_AVAILABLE).toBe(false);
    for (const operation of [
      'connect',
      'signMessage',
      'signTransaction',
    ] satisfies EconomicWalletOperation[]) {
      const underlyingProvider = vi.fn(async () => ({ ok: true }));
      await expect(invokeTrustedWalletTransport(operation)).rejects.toMatchObject({
        code: 'TRUSTED_WALLET_TRANSPORT_REQUIRED',
      });
      expect(underlyingProvider).not.toHaveBeenCalled();
      expect(invokeTrustedWalletTransport.toString()).not.toContain('unsafeMainWorldProvider');
    }
  });
});
