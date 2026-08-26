import { bytesToBase64, SolanaAddressSchema } from '@desk/domain';
import { z } from 'zod';

import { assertWalletMessageSignatureAuthentic } from './transaction-integrity';

const OriginSchema = z
  .string()
  .url()
  .max(256)
  .refine((value) => {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value;
  }, 'Expected an exact HTTP(S) origin');

const WalletContextBindingObjectSchema = z
  .object({
    tabId: z.number().int().nonnegative(),
    origin: OriginSchema,
    routeKey: z.string().url().max(2048),
    targetMint: SolanaAddressSchema,
    chain: z.enum(['solana:localnet', 'solana:devnet']),
  })
  .strict();

function refineRouteOrigin(
  value: { origin: string; routeKey: string },
  context: z.RefinementCtx,
): void {
  if (new URL(value.routeKey).origin !== value.origin) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['routeKey'],
      message: 'Route origin differs from the reviewed origin',
    });
  }
}

export const WalletContextBindingSchema =
  WalletContextBindingObjectSchema.superRefine(refineRouteOrigin);

export type WalletContextBinding = z.infer<typeof WalletContextBindingSchema>;

export type WalletConfirmationChallenge = Readonly<{
  message: Uint8Array;
  messageBase64: string;
  issuedAtMs: number;
  expiresAtMs: number;
}>;

export function sameWalletContextBinding(
  left: WalletContextBinding,
  right: WalletContextBinding,
): boolean {
  return (
    left.tabId === right.tabId &&
    left.origin === right.origin &&
    left.routeKey === right.routeKey &&
    left.targetMint === right.targetMint &&
    left.chain === right.chain
  );
}

export function createWalletConfirmationChallenge(input: {
  extensionId: string;
  confirmationId: string;
  expectedAddress: string;
  binding: WalletContextBinding;
  issuedAtMs: number;
  expiresAtMs: number;
  nonceBase64: string;
}): WalletConfirmationChallenge {
  const binding = WalletContextBindingSchema.parse(input.binding);
  if (!Number.isSafeInteger(input.issuedAtMs) || !Number.isSafeInteger(input.expiresAtMs)) {
    throw new Error('Wallet confirmation timestamps must be safe integers');
  }
  if (input.expiresAtMs <= input.issuedAtMs) {
    throw new Error('Wallet confirmation must expire after it is issued');
  }
  const fields = [
    'Desk Swap wallet confirmation',
    'Version: 1',
    `Extension: ${input.extensionId}`,
    `Confirmation: ${input.confirmationId}`,
    `Expected address: ${SolanaAddressSchema.parse(input.expectedAddress)}`,
    `Tab: ${binding.tabId}`,
    `Origin: ${binding.origin}`,
    `Route: ${binding.routeKey}`,
    `Asset mint: ${binding.targetMint}`,
    `Chain: ${binding.chain}`,
    `Issued at (ms): ${input.issuedAtMs}`,
    `Expires at (ms): ${input.expiresAtMs}`,
    `Nonce (base64): ${input.nonceBase64}`,
    '',
    'Only approve if the address and page above match the Desk Swap side panel.',
  ];
  const message = new TextEncoder().encode(fields.join('\n'));
  return {
    message,
    messageBase64: bytesToBase64(message),
    issuedAtMs: input.issuedAtMs,
    expiresAtMs: input.expiresAtMs,
  };
}

export async function verifyWalletConfirmationProof(input: {
  expectedAddress: string;
  challenge: WalletConfirmationChallenge;
  result: {
    address: string;
    signedMessageBase64: string;
    signatureBase64: string;
  };
  nowMs: number;
}): Promise<void> {
  if (input.nowMs >= input.challenge.expiresAtMs) {
    throw new Error('Wallet confirmation expired before verification');
  }
  if (input.result.address !== input.expectedAddress) {
    throw new Error('Wallet confirmed a different public key');
  }
  await assertWalletMessageSignatureAuthentic({
    expectedMessage: input.challenge.message,
    signedMessageBase64: input.result.signedMessageBase64,
    signatureBase64: input.result.signatureBase64,
    expectedSigner: input.expectedAddress,
  });
}

export function isTrustedSidePanelSender(
  sender: Pick<chrome.runtime.MessageSender, 'documentId' | 'id' | 'url'>,
  extensionId: string,
): boolean {
  if (sender.id !== extensionId || !sender.url) return false;
  try {
    const url = new URL(sender.url);
    return (
      url.protocol === 'chrome-extension:' &&
      url.hostname === extensionId &&
      url.pathname === '/sidepanel.html'
    );
  } catch {
    return false;
  }
}

export function sidePanelInstanceKey(
  sender: Pick<chrome.runtime.MessageSender, 'documentId' | 'id' | 'url'>,
  extensionId: string,
): string | null {
  if (!isTrustedSidePanelSender(sender, extensionId)) return null;
  return sender.documentId ?? sender.url ?? null;
}
