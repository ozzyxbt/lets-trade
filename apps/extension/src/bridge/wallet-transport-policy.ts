export const TRUSTED_WALLET_TRANSPORT_AVAILABLE = false as const;

/**
 * Production kill switch. No callable wallet/provider transport is exported
 * from the extension: economic authority must flow through the configured
 * trusted-signer handoff and its provider-time authorization protocol.
 */
