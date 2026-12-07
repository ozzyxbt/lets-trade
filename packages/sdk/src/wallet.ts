import { encodeSignedIntent, type SignedIntentPayload } from '@desk/api-client';
import {
  SolanaAddressSchema,
  bytesToHex,
  encodeBase58,
  formatBaseUnits,
  parsePositiveDecimalAmountToBaseUnits,
} from '@desk/domain';
import type { PublicKey } from '@solana/web3.js';

import type { DeskWalletAdapter } from './types.js';

export class DeskSdkError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DeskSdkError';
    this.code = code;
  }
}

export function assertConnectedWallet(
  wallet: DeskWalletAdapter | null | undefined,
): DeskWalletAdapter & { readonly publicKey: PublicKey } {
  if (wallet === null || wallet === undefined || wallet.publicKey === null) {
    throw new DeskSdkError(
      'WALLET_NOT_CONNECTED',
      'Connect a Solana wallet before performing this swap action.',
    );
  }
  return wallet as DeskWalletAdapter & { readonly publicKey: PublicKey };
}

export function generateRandomSaltHex(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function generateUuidV4(): string {
  if (typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function formatUsdcBaseUnits(baseUnits: string | bigint, decimals = 6): string {
  return formatBaseUnits(baseUnits, decimals, { trimTrailingZeros: true });
}

export function parseUsdcDecimalToBaseUnits(amount: string, decimals = 6): string {
  return parsePositiveDecimalAmountToBaseUnits(amount.trim(), decimals).toString();
}

/**
 * Resolves a marketplace card URL template (e.g. `"https://shop.example/cards/{mint}"`
 * or `"/cards/{mint}"`) for a validated Solana NFT mint. Rejects non-HTTPS external
 * protocols (such as `javascript:`) and embedded credentials.
 */
export function resolveMarketplaceCardUrl(
  template: string | null | undefined,
  mint: string,
): string | null {
  if (!template) return null;
  const parsedMint = SolanaAddressSchema.safeParse(mint);
  if (!parsedMint.success) return null;
  const trimmed = template.trim();
  if (!trimmed.includes('{mint}')) return null;
  const resolved = trimmed.replaceAll('{mint}', encodeURIComponent(parsedMint.data));
  if (resolved.startsWith('/') && !resolved.startsWith('//')) {
    return resolved;
  }
  try {
    const url = new URL(resolved);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

export async function signApiIntent<T extends SignedIntentPayload>(
  wallet: DeskWalletAdapter,
  intent: T,
): Promise<T & { readonly signatureBase58: string }> {
  const connected = assertConnectedWallet(wallet);
  if (connected.publicKey.toBase58() !== intent.signer) {
    throw new DeskSdkError(
      'SIGNER_MISMATCH',
      'Connected wallet public key does not match the signed intent signer.',
    );
  }
  const message = encodeSignedIntent(intent);
  const signature = await connected.signMessage(message);
  if (!(signature instanceof Uint8Array) || signature.length !== 64) {
    throw new DeskSdkError(
      'INVALID_SIGNATURE',
      'Wallet returned an invalid Ed25519 signature for the API intent.',
    );
  }
  return {
    ...intent,
    signatureBase58: encodeBase58(signature),
  };
}
