import { base64ToBytes, bytesToBase64, SolanaAddressSchema } from '@desk/domain';
import { parseTrustedSignerOrigin, TrustedSignerExtensionIdSchema } from '@desk/wallet-transport';
import { z } from 'zod';

import {
  AuthenticatedDocumentBindingSchema,
  type AuthenticatedDocumentBinding,
} from './authenticated-document';
import { assertWalletMessageSignatureAuthentic } from './transaction-integrity';

export const MAX_WALLET_CONFIRMATION_CHALLENGE_TTL_MS = 60_000 as const;
export const MAX_AUTHENTICATED_WALLET_SESSION_TTL_MS = 15 * 60_000;

const MARKETPLACE_ORIGINS = [
  'https://collectorcrypt.com',
  'https://www.collectorcrypt.com',
  'https://phygitals.com',
  'https://www.phygitals.com',
] as const;

const MarketplaceOriginSchema = z.enum(MARKETPLACE_ORIGINS);
const NonnegativeSafeIntegerSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const DocumentIdSchema = z.string().min(1).max(256);

const CanonicalMarketplaceRouteSchema = z
  .string()
  .url()
  .max(2_048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
        MARKETPLACE_ORIGINS.some((origin) => origin === url.origin) &&
        url.username === '' &&
        url.password === '' &&
        url.hash === '' &&
        `${url.origin}${url.pathname}${url.search}` === value
      );
    } catch {
      return false;
    }
  }, 'Expected an exact canonical allowlisted HTTPS marketplace route');

const SignerOriginSchema = z
  .string()
  .url()
  .max(256)
  .refine((value) => {
    try {
      return parseTrustedSignerOrigin(value, { allowDevelopmentLoopback: true }) === value;
    } catch {
      return false;
    }
  }, 'Expected an exact trusted signer origin');

const CanonicalNonceBase64Schema = z.string().refine((value) => {
  try {
    const bytes = base64ToBytes(value);
    return bytes.length === 32 && bytesToBase64(bytes) === value;
  } catch {
    return false;
  }
}, 'Expected canonical base64 for exactly 32 nonce bytes');

const WalletContextBindingObjectSchema = z
  .object({
    tabId: NonnegativeSafeIntegerSchema,
    origin: MarketplaceOriginSchema,
    routeKey: CanonicalMarketplaceRouteSchema,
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

const WalletConfirmationTranscriptObjectSchema = z
  .object({
    protocol: z.literal('desk-wallet-session'),
    version: z.literal(1),
    action: z.literal('authenticate'),
    extensionId: TrustedSignerExtensionIdSchema,
    confirmationId: z.string().uuid(),
    expectedAddress: SolanaAddressSchema,
    signerOrigin: SignerOriginSchema,
    binding: WalletContextBindingSchema,
    authenticatedDocument: AuthenticatedDocumentBindingSchema,
    sidePanelDocumentId: DocumentIdSchema,
    issuedAtMs: NonnegativeSafeIntegerSchema,
    expiresAtMs: NonnegativeSafeIntegerSchema,
    sessionExpiresAtMs: NonnegativeSafeIntegerSchema,
    nonceBase64: CanonicalNonceBase64Schema,
  })
  .strict();

export const WalletConfirmationTranscriptSchema =
  WalletConfirmationTranscriptObjectSchema.superRefine((value, context) => {
    if (
      value.expiresAtMs <= value.issuedAtMs ||
      value.expiresAtMs - value.issuedAtMs > MAX_WALLET_CONFIRMATION_CHALLENGE_TTL_MS
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expiresAtMs'],
        message: 'Wallet confirmation challenge must have a positive TTL of at most 60 seconds',
      });
    }
    if (
      value.sessionExpiresAtMs < value.expiresAtMs ||
      value.sessionExpiresAtMs <= value.issuedAtMs ||
      value.sessionExpiresAtMs - value.issuedAtMs > MAX_AUTHENTICATED_WALLET_SESSION_TTL_MS
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sessionExpiresAtMs'],
        message: 'Wallet session must cover its challenge without exceeding 15 minutes',
      });
    }
  });

export type WalletConfirmationTranscript = z.infer<typeof WalletConfirmationTranscriptSchema>;

export type WalletConfirmationChallenge = Readonly<{
  transcript: WalletConfirmationTranscript;
  message: Uint8Array;
  messageBase64: string;
  issuedAtMs: number;
  expiresAtMs: number;
  sessionExpiresAtMs: number;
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

function canonicalWalletConfirmationTranscript(transcript: WalletConfirmationTranscript): string {
  // Build a fresh fixed-order object rather than serializing caller-owned data.
  // JSON escaping makes every dynamic string unambiguous, including in wallet UIs.
  return JSON.stringify({
    protocol: transcript.protocol,
    version: transcript.version,
    action: transcript.action,
    extensionId: transcript.extensionId,
    confirmationId: transcript.confirmationId,
    expectedAddress: transcript.expectedAddress,
    signerOrigin: transcript.signerOrigin,
    binding: {
      tabId: transcript.binding.tabId,
      origin: transcript.binding.origin,
      routeKey: transcript.binding.routeKey,
      targetMint: transcript.binding.targetMint,
      chain: transcript.binding.chain,
    },
    authenticatedDocument: {
      documentId: transcript.authenticatedDocument.documentId,
      documentEpoch: transcript.authenticatedDocument.documentEpoch,
    },
    sidePanelDocumentId: transcript.sidePanelDocumentId,
    issuedAtMs: transcript.issuedAtMs,
    expiresAtMs: transcript.expiresAtMs,
    sessionExpiresAtMs: transcript.sessionExpiresAtMs,
    nonceBase64: transcript.nonceBase64,
  });
}

/** Rebuilds the exact signed bytes from a strict persisted transcript. */
export function walletConfirmationChallengeFromTranscript(
  raw: unknown,
): WalletConfirmationChallenge {
  const transcript = WalletConfirmationTranscriptSchema.parse(raw);
  const message = new TextEncoder().encode(canonicalWalletConfirmationTranscript(transcript));
  return {
    transcript,
    message,
    messageBase64: bytesToBase64(message),
    issuedAtMs: transcript.issuedAtMs,
    expiresAtMs: transcript.expiresAtMs,
    sessionExpiresAtMs: transcript.sessionExpiresAtMs,
  };
}

export function createWalletConfirmationChallenge(input: {
  extensionId: string;
  confirmationId: string;
  expectedAddress: string;
  signerOrigin: string;
  binding: WalletContextBinding;
  authenticatedDocument: AuthenticatedDocumentBinding;
  sidePanelDocumentId: string;
  issuedAtMs: number;
  expiresAtMs: number;
  sessionExpiresAtMs: number;
  nonceBase64: string;
}): WalletConfirmationChallenge {
  return walletConfirmationChallengeFromTranscript({
    protocol: 'desk-wallet-session',
    version: 1,
    action: 'authenticate',
    extensionId: input.extensionId,
    confirmationId: input.confirmationId,
    expectedAddress: input.expectedAddress,
    signerOrigin: input.signerOrigin,
    binding: input.binding,
    authenticatedDocument: input.authenticatedDocument,
    sidePanelDocumentId: input.sidePanelDocumentId,
    issuedAtMs: input.issuedAtMs,
    expiresAtMs: input.expiresAtMs,
    sessionExpiresAtMs: input.sessionExpiresAtMs,
    nonceBase64: input.nonceBase64,
  });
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
  const nowMs = NonnegativeSafeIntegerSchema.parse(input.nowMs);
  // Never trust the caller-owned cached Uint8Array or base64 projection. A
  // coordinator can persist only the transcript and reconstruct these bytes.
  const challenge = walletConfirmationChallengeFromTranscript(input.challenge.transcript);
  if (nowMs < challenge.issuedAtMs || nowMs >= challenge.expiresAtMs) {
    throw new Error('Wallet confirmation is outside its challenge validity window');
  }
  const expectedAddress = SolanaAddressSchema.parse(input.expectedAddress);
  if (
    challenge.transcript.expectedAddress !== expectedAddress ||
    input.result.address !== expectedAddress
  ) {
    throw new Error('Wallet confirmed a different public key');
  }
  await assertWalletMessageSignatureAuthentic({
    expectedMessage: challenge.message,
    signedMessageBase64: input.result.signedMessageBase64,
    signatureBase64: input.result.signatureBase64,
    expectedSigner: expectedAddress,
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
  const documentId = DocumentIdSchema.safeParse(sender.documentId);
  return documentId.success ? documentId.data : null;
}
