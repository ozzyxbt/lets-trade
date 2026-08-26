export const TRUSTED_WALLET_TRANSPORT_AVAILABLE = false as const;

export type EconomicWalletOperation = 'connect' | 'signMessage' | 'signTransaction';

export class TrustedWalletTransportRequiredError extends Error {
  readonly code = 'TRUSTED_WALLET_TRANSPORT_REQUIRED';

  constructor(operation: EconomicWalletOperation) {
    super(
      `${operation} is disabled until Desk uses an extension-controlled trusted wallet origin.`,
    );
    this.name = 'TrustedWalletTransportRequiredError';
  }
}

/**
 * Production kill switch. MAIN-world wallet objects are page-controlled and
 * may proxy a different payload into the real wallet. Replacing this module
 * with a reviewed trusted-origin transport is required before changing policy.
 */
export async function invokeTrustedWalletTransport<Result>(
  operation: EconomicWalletOperation,
): Promise<Result> {
  // There is deliberately no unsafe provider callback in the production API.
  // Enabling requires replacing this implementation with a trusted-origin
  // adapter, not flipping a boolean around marketplace MAIN-world wiring.
  throw new TrustedWalletTransportRequiredError(operation);
}
