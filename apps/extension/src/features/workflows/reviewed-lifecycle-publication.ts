import {
  CancelObservationRequestSchema,
  OfferAttemptRequestSchema,
  type CancelObservationRequest,
  type CancelObservationResponse,
  type OfferAttemptRequest,
  type OfferAttemptResponse,
  type SignedIntentPayload,
} from '@desk/api-client';
import { bytesToHex, sha256 } from '@desk/domain';
import { z } from 'zod';

import {
  ReviewedApiIntentSigningCommandSchema,
  type ReviewedApiIntentSigningCommand,
} from '../../bridge/reviewed-message-signing';
import { recordCancelObservation, recordOfferAttempt } from '../../lib/api';

const OfferHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const SignatureSchema = z.string().min(64).max(88);
const SignedResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      result: z
        .object({
          address: z.string(),
          intent: z.unknown(),
          signatureBase58: SignatureSchema,
          authorization: z.literal('reviewed-trusted-origin'),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: z
        .object({
          code: z.string(),
          message: z.string(),
          userCancelled: z.boolean(),
          retryable: z.boolean(),
        })
        .strict(),
    })
    .strict(),
]);

export type LifecycleWalletBinding = Readonly<{
  tabId: number;
  origin: string;
  routeKey: string;
  targetMint: string;
  address: string;
  chain: 'solana:localnet' | 'solana:devnet';
}>;

type LifecycleCommon = Readonly<{
  wallet: LifecycleWalletBinding;
  programId: string;
  expectedClusterGenesisHash: string;
  canonicalOfferBase64: string;
  offerHash: string;
  workflowId: string;
  txSignature: string;
  issuedAtUnix: bigint;
  lifetimeSeconds?: bigint;
  timeoutMs?: number;
}>;

export type LifecycleCommandInput =
  | (LifecycleCommon & Readonly<{ action: 'cancel_observation' }>)
  | (LifecycleCommon &
      Readonly<{
        action: 'offer_attempt';
        outcome: 'submitted' | 'failed';
        errorCode: string | null;
      }>);

export type ReviewedLifecyclePublication =
  | Readonly<{
      action: 'cancel_observation';
      command: ReviewedApiIntentSigningCommand;
      request: CancelObservationRequest;
      response: CancelObservationResponse;
    }>
  | Readonly<{
      action: 'offer_attempt';
      command: ReviewedApiIntentSigningCommand;
      request: OfferAttemptRequest;
      response: OfferAttemptResponse;
    }>;

function uuidV4Encoding(bytes: Uint8Array): string {
  const value = bytes.slice(0, 16);
  value[6] = (value[6]! & 0x0f) | 0x40;
  value[8] = (value[8]! & 0x3f) | 0x80;
  const hex = bytesToHex(value);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Stable API replay key for one exact transaction observation. */
export async function lifecycleIntentNonce(input: {
  action: 'cancel_observation' | 'offer_attempt';
  signer: string;
  offerHash: string;
  txSignature: string;
  outcome?: 'submitted' | 'failed';
  errorCode?: string | null;
}): Promise<string> {
  const preimage = new TextEncoder().encode(
    [
      'DESK_LIFECYCLE_INTENT_V1',
      input.action,
      input.signer,
      OfferHashSchema.parse(input.offerHash),
      input.txSignature,
      input.outcome ?? '',
      input.errorCode ?? '',
    ].join('\u0000'),
  );
  return uuidV4Encoding(await sha256(preimage));
}

export async function buildReviewedLifecycleCommand(
  input: LifecycleCommandInput,
): Promise<ReviewedApiIntentSigningCommand> {
  const lifetimeSeconds = input.lifetimeSeconds ?? 300n;
  if (input.issuedAtUnix < 0n || lifetimeSeconds < 1n || lifetimeSeconds > 300n) {
    throw new Error('Lifecycle intent requires a 1..300 second nonnegative time window.');
  }
  const nonce = await lifecycleIntentNonce({
    action: input.action,
    signer: input.wallet.address,
    offerHash: input.offerHash,
    txSignature: input.txSignature,
    ...(input.action === 'offer_attempt'
      ? { outcome: input.outcome, errorCode: input.errorCode }
      : {}),
  });
  const commonIntent = {
    intentVersion: 1 as const,
    chain: 'solana' as const,
    clusterGenesisHash: input.expectedClusterGenesisHash,
    programId: input.programId,
    signer: input.wallet.address,
    offerHash: input.offerHash,
    canonicalOfferBase64: input.canonicalOfferBase64,
    txSignature: input.txSignature,
    issuedAtUnix: input.issuedAtUnix.toString(),
    expiresAtUnix: (input.issuedAtUnix + lifetimeSeconds).toString(),
    nonce,
  };
  return ReviewedApiIntentSigningCommandSchema.parse({
    type: 'SIGN_REVIEWED_API_INTENT',
    ...input.wallet,
    workflowId: input.workflowId,
    intent:
      input.action === 'cancel_observation'
        ? { ...commonIntent, action: input.action }
        : {
            ...commonIntent,
            action: input.action,
            outcome: input.outcome,
            errorCode: input.errorCode,
          },
    timeoutMs: input.timeoutMs ?? 60_000,
  });
}

function expectedSignedIntent(command: ReviewedApiIntentSigningCommand): SignedIntentPayload {
  if (command.intent.action === 'asset_preference') {
    throw new Error('Lifecycle publication does not accept asset preferences.');
  }
  const intent = command.intent;
  const common = {
    intentVersion: intent.intentVersion,
    chain: intent.chain,
    clusterGenesisHash: intent.clusterGenesisHash,
    programId: intent.programId,
    signer: intent.signer,
    offerHash: intent.offerHash,
    txSignature: intent.txSignature,
    issuedAtUnix: intent.issuedAtUnix,
    expiresAtUnix: intent.expiresAtUnix,
    nonce: intent.nonce,
  } as const;
  return intent.action === 'cancel_observation'
    ? { ...common, action: intent.action }
    : {
        ...common,
        action: intent.action,
        outcome: intent.outcome,
        errorCode: intent.errorCode,
      };
}

function exactJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(exactJson).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, nested]) => `${JSON.stringify(key)}:${exactJson(nested)}`)
    .join(',')}}`;
}

/**
 * Signs one exact workflow-bound lifecycle intent and records it through the
 * Desk API. Both activation gates run before any runtime or network side
 * effect. Reusing the same command retries the exact nonce, timestamps, and
 * request bytes.
 */
export async function signAndRecordReviewedLifecycle(input: {
  economicActionsEnabled: boolean;
  trustedTransportAvailable: boolean;
  command: ReviewedApiIntentSigningCommand;
  sendRuntimeMessage?: (message: ReviewedApiIntentSigningCommand) => Promise<unknown>;
  recordCancel?: (
    offerHash: string,
    request: CancelObservationRequest,
  ) => Promise<CancelObservationResponse>;
  recordAttempt?: (
    offerHash: string,
    request: OfferAttemptRequest,
  ) => Promise<OfferAttemptResponse>;
}): Promise<ReviewedLifecyclePublication> {
  if (!input.economicActionsEnabled || !input.trustedTransportAvailable) {
    throw new Error('Trusted Desk wallet transport is required before lifecycle publication.');
  }
  const command = ReviewedApiIntentSigningCommandSchema.parse(input.command);
  if (command.intent.action === 'asset_preference') {
    throw new Error('Expected a transaction-workflow lifecycle intent.');
  }
  const raw = await (input.sendRuntimeMessage ?? chrome.runtime.sendMessage)(command);
  const signing = SignedResponseSchema.parse(raw);
  if (!signing.ok) throw new Error(`${signing.error.code}: ${signing.error.message}`);
  if (signing.result.address !== command.address) {
    throw new Error('Trusted signer response differs from the reviewed lifecycle signer.');
  }
  const expectedIntent = expectedSignedIntent(command);
  if (exactJson(signing.result.intent) !== exactJson(expectedIntent)) {
    throw new Error('Trusted signer response differs from the exact reviewed lifecycle intent.');
  }

  if (command.intent.action === 'cancel_observation') {
    const request = CancelObservationRequestSchema.parse({
      ...expectedIntent,
      signatureBase58: signing.result.signatureBase58,
    });
    const response = await (input.recordCancel ?? recordCancelObservation)(
      command.intent.offerHash,
      request,
    );
    if (response.txSignature !== command.intent.txSignature) {
      throw new Error('Desk API cancellation response differs from the reviewed transaction.');
    }
    return { action: command.intent.action, command, request, response };
  }

  const request = OfferAttemptRequestSchema.parse({
    ...expectedIntent,
    signatureBase58: signing.result.signatureBase58,
  });
  const response = await (input.recordAttempt ?? recordOfferAttempt)(
    command.intent.offerHash,
    request,
  );
  if (
    response.txSignature !== command.intent.txSignature ||
    response.state !==
      (command.intent.outcome === 'submitted' ? 'client_submitted' : 'client_failed')
  ) {
    throw new Error('Desk API attempt response differs from the reviewed transaction outcome.');
  }
  return { action: command.intent.action, command, request, response };
}
