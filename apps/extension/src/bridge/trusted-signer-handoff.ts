import { base64ToBytes, bytesToHex, sha256, SolanaAddressSchema } from '@desk/domain';
import {
  createSecretToken,
  createTrustedSignerRequest,
  MAX_TRUSTED_SIGNER_RECOVERY_TTL_MS,
  MAX_TRUSTED_SIGNER_REQUEST_TTL_MS,
  parseTrustedSignerOrigin,
  TRUSTED_SIGNER_PATH,
  TRUSTED_SIGNER_PROTOCOL,
  TRUSTED_SIGNER_PROTOCOL_VERSION,
  trustedSignerLaunchUrl,
  TrustedSignerCapabilitySchema,
  TrustedSignerExtensionIdSchema,
  TrustedSignerResultSchema,
  type TrustedSignerContext,
  type TrustedSignerRequest,
  type TrustedSignerRequestBody,
  type TrustedSignerResult,
} from '@desk/wallet-transport';
import { z } from 'zod';

import type {
  TrustedSignerRuntime,
  TrustedSignerRuntimeTerminalRequest,
} from './trusted-signer-runtime';
import { TrustedSignerRuntimeIssueResultSchema } from './trusted-signer-runtime';

const NonnegativeSafeIntegerSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const PositiveSafeIntegerSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const TrustedSignerLaunchBoundsSchema = z
  .object({
    notBeforeMs: NonnegativeSafeIntegerSchema,
    expiresAtMs: PositiveSafeIntegerSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.notBeforeMs >= value.expiresAtMs) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['notBeforeMs'],
        message: 'Trusted signer launch bounds are already expired',
      });
    }
  });
export type TrustedSignerLaunchBounds = z.infer<typeof TrustedSignerLaunchBoundsSchema>;

export const TrustedSignerPersistenceReceiptSchema = z
  .object({ persistedAtMs: NonnegativeSafeIntegerSchema })
  .strict();
export type TrustedSignerPersistenceReceipt = z.infer<typeof TrustedSignerPersistenceReceiptSchema>;

export const TrustedSignerLaunchAuthorizationReceiptSchema = z
  .object({ authorizedAtMs: NonnegativeSafeIntegerSchema })
  .strict();
export type TrustedSignerLaunchAuthorizationReceipt = z.infer<
  typeof TrustedSignerLaunchAuthorizationReceiptSchema
>;

const TrustedSignerOuterCorrelationCommonShape = {
  version: z.literal(1),
  requestId: z.string().uuid(),
  requestDigestHex: DigestSchema,
  operation: z.enum(['connect', 'signMessage', 'signTransaction']),
  expectedAddress: SolanaAddressSchema.nullable(),
  payloadDigestHex: DigestSchema.nullable(),
  expectedSignerTabId: NonnegativeSafeIntegerSchema,
  issuedAtMs: NonnegativeSafeIntegerSchema,
  expiresAtMs: PositiveSafeIntegerSchema,
  recoveryExpiresAtMs: PositiveSafeIntegerSchema,
} as const;

const IssuedTrustedSignerOuterCorrelationSchema = z
  .object({
    ...TrustedSignerOuterCorrelationCommonShape,
    phase: z.literal('issued'),
  })
  .strict();

const LaunchAttemptedTrustedSignerOuterCorrelationSchema = z
  .object({
    ...TrustedSignerOuterCorrelationCommonShape,
    phase: z.literal('launch_attempted'),
    launchAttemptedAtMs: NonnegativeSafeIntegerSchema,
  })
  .strict();

const ConsumedPendingAckTrustedSignerOuterCorrelationSchema = z
  .object({
    ...TrustedSignerOuterCorrelationCommonShape,
    phase: z.literal('consumed_pending_ack'),
    launchAttemptedAtMs: NonnegativeSafeIntegerSchema,
    consumedAtMs: NonnegativeSafeIntegerSchema,
  })
  .strict();

const CancelledPendingAckTrustedSignerOuterCorrelationSchema = z
  .object({
    ...TrustedSignerOuterCorrelationCommonShape,
    phase: z.literal('cancelled_pending_ack'),
    launchAttemptedAtMs: NonnegativeSafeIntegerSchema,
    cancelledAtMs: NonnegativeSafeIntegerSchema,
    reason: z.enum(['USER_REJECTED', 'WALLET_UNAVAILABLE', 'WALLET_ERROR']),
    promptStarted: z.boolean(),
  })
  .strict();

/**
 * Non-secret transport correlation for an outer chrome.storage.local reviewed
 * workflow. The 256-bit capability and signer-document claim ID are
 * intentionally absent: they remain in chrome.storage.session so a browser
 * restart destroys them as designed.
 */
export const TrustedSignerOuterCorrelationSchema = z
  .discriminatedUnion('phase', [
    IssuedTrustedSignerOuterCorrelationSchema,
    LaunchAttemptedTrustedSignerOuterCorrelationSchema,
    ConsumedPendingAckTrustedSignerOuterCorrelationSchema,
    CancelledPendingAckTrustedSignerOuterCorrelationSchema,
  ])
  .superRefine((value, context) => {
    if (
      value.expiresAtMs <= value.issuedAtMs ||
      value.expiresAtMs - value.issuedAtMs > MAX_TRUSTED_SIGNER_REQUEST_TTL_MS
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expiresAtMs'],
        message: 'Trusted signer request TTL is invalid',
      });
    }
    if (
      value.recoveryExpiresAtMs < value.expiresAtMs ||
      value.recoveryExpiresAtMs - value.issuedAtMs > MAX_TRUSTED_SIGNER_RECOVERY_TTL_MS
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['recoveryExpiresAtMs'],
        message: 'Trusted signer recovery TTL is invalid',
      });
    }
    const connectFieldsAreNull = value.expectedAddress === null && value.payloadDigestHex === null;
    const authorizingFieldsArePresent =
      value.expectedAddress !== null && value.payloadDigestHex !== null;
    if (
      (value.operation === 'connect' && !connectFieldsAreNull) ||
      (value.operation !== 'connect' && !authorizingFieldsArePresent)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['operation'],
        message: 'Trusted signer operation fields disagree',
      });
    }
    if (value.operation === 'connect' && value.recoveryExpiresAtMs !== value.expiresAtMs) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['recoveryExpiresAtMs'],
        message: 'Wallet discovery cannot retain a post-request recovery window',
      });
    }
    if (
      value.phase !== 'issued' &&
      (value.launchAttemptedAtMs < value.issuedAtMs ||
        value.launchAttemptedAtMs >= value.expiresAtMs)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['launchAttemptedAtMs'],
        message: 'Trusted signer launch attempt is outside request validity',
      });
    }
    if (
      value.phase === 'consumed_pending_ack' &&
      (value.consumedAtMs < value.launchAttemptedAtMs ||
        value.consumedAtMs >= value.recoveryExpiresAtMs)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['consumedAtMs'],
        message: 'Trusted signer consumption is outside recovery validity',
      });
    }
    if (
      value.phase === 'cancelled_pending_ack' &&
      (value.cancelledAtMs < value.launchAttemptedAtMs ||
        value.cancelledAtMs >=
          (value.promptStarted ? value.recoveryExpiresAtMs : value.expiresAtMs))
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cancelledAtMs'],
        message: 'Trusted signer cancellation is outside recovery validity',
      });
    }
  });

export type TrustedSignerOuterCorrelation = z.infer<typeof TrustedSignerOuterCorrelationSchema>;
export type IssuedTrustedSignerOuterCorrelation = Extract<
  TrustedSignerOuterCorrelation,
  { phase: 'issued' }
>;
export type LaunchAttemptedTrustedSignerOuterCorrelation = Extract<
  TrustedSignerOuterCorrelation,
  { phase: 'launch_attempted' }
>;
export type ConsumedPendingAckTrustedSignerOuterCorrelation = Extract<
  TrustedSignerOuterCorrelation,
  { phase: 'consumed_pending_ack' }
>;
export type CancelledPendingAckTrustedSignerOuterCorrelation = Extract<
  TrustedSignerOuterCorrelation,
  { phase: 'cancelled_pending_ack' }
>;

export type TrustedSignerHandoffMarketplaceContext = Omit<
  TrustedSignerContext,
  'extensionId' | 'signerOrigin' | 'signerPath'
>;

export type TrustedSignerHandoffOperation =
  | Readonly<{ operation: 'connect' }>
  | Readonly<{
      operation: 'signMessage';
      expectedAddress: string;
      reviewAction: 'wallet_confirmation' | 'offer' | 'api_intent';
      messageBase64: string;
    }>
  | Readonly<{
      operation: 'signTransaction';
      expectedAddress: string;
      reviewAction: 'alt_lifecycle' | 'create_prep' | 'cancel' | 'atomic_fill';
      transactionBase64: string;
      transactionKind: 'legacy' | 'versioned';
    }>;

export interface TrustedSignerHandoffTabApi {
  create(properties: Readonly<{ url: 'about:blank'; active: false }>): Promise<{ id?: number }>;
  update(tabId: number, properties: Readonly<{ url: string; active: true }>): Promise<unknown>;
  remove(tabId: number): Promise<void>;
}

export type TrustedSignerHandoffRuntime = Pick<
  TrustedSignerRuntime,
  | 'issue'
  | 'recoverCompletedForRequest'
  | 'lookupCompletedForRequest'
  | 'recoverOutcomeForRequest'
  | 'lookupTerminalForRequest'
  | 'acknowledgeCompletedHandoff'
  | 'acknowledgeCancelledHandoff'
>;

export type StartTrustedSignerHandoffInput = Readonly<{
  /** The already-created outer reviewed-workflow prompt request ID. */
  requestId: string;
  context: TrustedSignerHandoffMarketplaceContext;
  /** Exact outer reviewed resource expiry; transport recovery never exceeds it. */
  resourceExpiresAtMs: number;
  /**
   * Optional live-request ceiling. This bounds provider invocation without
   * shortening the outer workflow's post-prompt recovery window.
   */
  requestExpiresAtMs?: number;
  operation: TrustedSignerHandoffOperation;
  /** Persist only this non-secret correlation into the outer claim. */
  persistOuterCorrelation: (
    correlation: IssuedTrustedSignerOuterCorrelation,
    bounds: TrustedSignerLaunchBounds,
  ) => Promise<TrustedSignerPersistenceReceipt>;
  /**
   * Final outer-record re-read/CAS plus an independent exact-command
   * comparison after launch_attempted is durable. The full request is
   * transient because it contains the session-only capability: the callback
   * must neither persist nor log it.
   */
  assertBeforeLaunch: (
    correlation: LaunchAttemptedTrustedSignerOuterCorrelation,
    request: TrustedSignerRequest,
    bounds: TrustedSignerLaunchBounds,
  ) => Promise<TrustedSignerLaunchAuthorizationReceipt>;
  /** Durably mark ambiguity immediately before the only navigation attempt. */
  persistLaunchAttempted: (
    correlation: LaunchAttemptedTrustedSignerOuterCorrelation,
    bounds: TrustedSignerLaunchBounds,
  ) => Promise<TrustedSignerPersistenceReceipt>;
}>;

export type StartedTrustedSignerHandoff = Readonly<{
  correlation: LaunchAttemptedTrustedSignerOuterCorrelation;
}>;

export type RecoverTrustedSignerHandoffInput = Readonly<{
  correlation: unknown;
  context: TrustedSignerHandoffMarketplaceContext;
  operation: TrustedSignerHandoffOperation;
}>;

export type RecoveredTrustedSignerHandoff = Readonly<{
  correlation:
    | LaunchAttemptedTrustedSignerOuterCorrelation
    | ConsumedPendingAckTrustedSignerOuterCorrelation;
  result: TrustedSignerResult;
}>;

export type TrustedSignerCancellation = Readonly<{
  reason: 'USER_REJECTED' | 'WALLET_UNAVAILABLE' | 'WALLET_ERROR';
  cancelledAtMs: number;
  promptStarted: boolean;
}>;

export type RecoveredTrustedSignerOutcome =
  | Readonly<{
      status: 'completed';
      correlation:
        | LaunchAttemptedTrustedSignerOuterCorrelation
        | ConsumedPendingAckTrustedSignerOuterCorrelation;
      result: TrustedSignerResult;
    }>
  | Readonly<{
      status: 'cancelled';
      correlation:
        | LaunchAttemptedTrustedSignerOuterCorrelation
        | CancelledPendingAckTrustedSignerOuterCorrelation;
      cancellation: TrustedSignerCancellation;
    }>;

export type AcknowledgeTrustedSignerHandoffInput = RecoverTrustedSignerHandoffInput &
  Readonly<{
    /**
     * Exact result already signature/bytes/chain validated and atomically
     * stored with consumed_pending_ack in the authenticated outer record.
     */
    expectedResult: unknown;
    /**
     * Re-read the outer record and independently prove that this exact result
     * is still authenticated and durably consumed. Return literal true only
     * after all crypto/semantic checks succeed; throw on any uncertainty.
     */
    confirmDurablyConsumed: (
      correlation: ConsumedPendingAckTrustedSignerOuterCorrelation,
      result: TrustedSignerResult,
    ) => Promise<true>;
  }>;

export type TrustedSignerHandoffAcknowledgement = Readonly<{
  status: 'acknowledged' | 'already_absent';
  result: TrustedSignerResult;
}>;

export type AcknowledgeTrustedSignerCancellationInput = RecoverTrustedSignerHandoffInput &
  Readonly<{
    cancellation: TrustedSignerCancellation;
    confirmDurablyCancelled: (
      correlation: CancelledPendingAckTrustedSignerOuterCorrelation,
      cancellation: TrustedSignerCancellation,
    ) => Promise<true>;
  }>;

export type TrustedSignerCancellationAcknowledgement = Readonly<{
  status: 'acknowledged' | 'already_absent';
  cancellation: TrustedSignerCancellation;
}>;

export interface TrustedSignerHandoffControllerInput {
  runtime: TrustedSignerHandoffRuntime;
  signerOrigin: string;
  extensionId: string;
  tabs: TrustedSignerHandoffTabApi;
  now?: () => number;
  createCapability?: () => string;
}

type ExactRequestInput = Readonly<{
  requestId: string;
  capability: string;
  issuedAtMs: number;
  expiresAtMs: number;
  recoveryExpiresAtMs: number;
  context: TrustedSignerHandoffMarketplaceContext;
  operation: TrustedSignerHandoffOperation;
}>;

async function payloadDigest(base64: string): Promise<string> {
  return bytesToHex(await sha256(base64ToBytes(base64)));
}

function assertClock(nowMs: number, resourceExpiresAtMs: number): void {
  NonnegativeSafeIntegerSchema.parse(nowMs);
  PositiveSafeIntegerSchema.parse(resourceExpiresAtMs);
  if (resourceExpiresAtMs <= nowMs) {
    throw new Error('Trusted signer handoff resource already expired');
  }
}

function exactJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function markTrustedSignerConsumedPendingAck(
  rawCorrelation: unknown,
  consumedAtMs: number,
): ConsumedPendingAckTrustedSignerOuterCorrelation {
  const correlation = TrustedSignerOuterCorrelationSchema.parse(rawCorrelation);
  if (correlation.phase !== 'launch_attempted') {
    throw new Error('Only a launched trusted signer handoff can become consumed');
  }
  return TrustedSignerOuterCorrelationSchema.parse({
    ...correlation,
    phase: 'consumed_pending_ack',
    consumedAtMs,
  }) as ConsumedPendingAckTrustedSignerOuterCorrelation;
}

export function markTrustedSignerCancelledPendingAck(
  rawCorrelation: unknown,
  cancellation: TrustedSignerCancellation,
): CancelledPendingAckTrustedSignerOuterCorrelation {
  const correlation = TrustedSignerOuterCorrelationSchema.parse(rawCorrelation);
  if (correlation.phase !== 'launch_attempted') {
    throw new Error('Only a launched trusted signer handoff can become cancelled');
  }
  return TrustedSignerOuterCorrelationSchema.parse({
    ...correlation,
    phase: 'cancelled_pending_ack',
    ...cancellation,
  }) as CancelledPendingAckTrustedSignerOuterCorrelation;
}

/**
 * Two-phase trusted-signer launch/recovery controller. `start` ends after the
 * signer-tab navigation is accepted; it never waits for a wallet result. A
 * later explicit outer-workflow action calls `recoverCompleted`, performs every
 * cryptographic/semantic check, durably stores the result plus
 * `consumed_pending_ack`, and only then calls `acknowledgeDurablyConsumed`.
 */
export class TrustedSignerHandoffController {
  readonly #runtime: TrustedSignerHandoffRuntime;
  readonly #signerOrigin: string;
  readonly #extensionId: string;
  readonly #tabs: TrustedSignerHandoffTabApi;
  readonly #now: () => number;
  readonly #createCapability: () => string;

  constructor(input: TrustedSignerHandoffControllerInput) {
    this.#runtime = input.runtime;
    this.#signerOrigin = parseTrustedSignerOrigin(input.signerOrigin);
    this.#extensionId = TrustedSignerExtensionIdSchema.parse(input.extensionId);
    this.#tabs = input.tabs;
    this.#now = input.now ?? Date.now;
    this.#createCapability = input.createCapability ?? createSecretToken;
  }

  async #createExactRequest(input: ExactRequestInput): Promise<TrustedSignerRequest> {
    const common = {
      protocol: TRUSTED_SIGNER_PROTOCOL,
      version: TRUSTED_SIGNER_PROTOCOL_VERSION,
      requestId: input.requestId,
      capability: input.capability,
      issuedAtMs: input.issuedAtMs,
      expiresAtMs: input.expiresAtMs,
      recoveryExpiresAtMs: input.recoveryExpiresAtMs,
      context: {
        ...input.context,
        extensionId: this.#extensionId,
        signerOrigin: this.#signerOrigin,
        signerPath: TRUSTED_SIGNER_PATH,
      },
    } as const;

    let body: TrustedSignerRequestBody;
    switch (input.operation.operation) {
      case 'connect':
        body = {
          ...common,
          operation: 'connect',
          expectedAddress: null,
          reviewAction: 'wallet_discovery',
        };
        break;
      case 'signMessage':
        body = {
          ...common,
          operation: 'signMessage',
          expectedAddress: input.operation.expectedAddress,
          reviewAction: input.operation.reviewAction,
          messageBase64: input.operation.messageBase64,
          payloadDigestHex: await payloadDigest(input.operation.messageBase64),
        };
        break;
      case 'signTransaction':
        body = {
          ...common,
          operation: 'signTransaction',
          expectedAddress: input.operation.expectedAddress,
          reviewAction: input.operation.reviewAction,
          transactionBase64: input.operation.transactionBase64,
          transactionKind: input.operation.transactionKind,
          payloadDigestHex: await payloadDigest(input.operation.transactionBase64),
        };
        break;
    }
    return createTrustedSignerRequest(body);
  }

  #nonSecretCorrelation(
    request: TrustedSignerRequest,
    expectedSignerTabId: number,
  ): IssuedTrustedSignerOuterCorrelation {
    return TrustedSignerOuterCorrelationSchema.parse({
      version: 1,
      phase: 'issued',
      requestId: request.body.requestId,
      requestDigestHex: request.requestDigestHex,
      operation: request.body.operation,
      expectedAddress: request.body.expectedAddress,
      payloadDigestHex: request.body.operation === 'connect' ? null : request.body.payloadDigestHex,
      expectedSignerTabId,
      issuedAtMs: request.body.issuedAtMs,
      expiresAtMs: request.body.expiresAtMs,
      recoveryExpiresAtMs: request.body.recoveryExpiresAtMs,
    }) as IssuedTrustedSignerOuterCorrelation;
  }

  async #bestEffortClosePreallocatedTab(tabId: number): Promise<void> {
    try {
      await this.#tabs.remove(tabId);
    } catch {
      // The inactive tab may already have disappeared. No signer URL was
      // navigated to, so close failure cannot create a wallet prompt.
    }
  }

  async start(input: StartTrustedSignerHandoffInput): Promise<StartedTrustedSignerHandoff> {
    const issuedAtMs = this.#now();
    assertClock(issuedAtMs, input.resourceExpiresAtMs);
    const requestExpiresAtMs = input.requestExpiresAtMs ?? input.resourceExpiresAtMs;
    assertClock(issuedAtMs, requestExpiresAtMs);
    const capability = TrustedSignerCapabilitySchema.parse(this.#createCapability());
    const expiresAtMs = Math.min(
      requestExpiresAtMs,
      input.resourceExpiresAtMs,
      issuedAtMs + MAX_TRUSTED_SIGNER_REQUEST_TTL_MS,
    );
    const recoveryExpiresAtMs =
      input.operation.operation === 'connect'
        ? expiresAtMs
        : Math.min(input.resourceExpiresAtMs, issuedAtMs + MAX_TRUSTED_SIGNER_RECOVERY_TTL_MS);
    // Authenticate every caller-controlled field before any tab side effect.
    const request = await this.#createExactRequest({
      requestId: input.requestId,
      capability,
      issuedAtMs,
      expiresAtMs,
      recoveryExpiresAtMs,
      context: input.context,
      operation: input.operation,
    });
    // Keep the reviewed marketplace tab active through the final context/CAS
    // checks. The signer becomes active only in the last update below.
    const preallocated = await this.#tabs.create({ url: 'about:blank', active: false });
    const tabId = NonnegativeSafeIntegerSchema.parse(preallocated.id);
    let navigationAttempted = false;
    try {
      const issueNowMs = NonnegativeSafeIntegerSchema.parse(this.#now());
      if (issueNowMs < request.body.issuedAtMs || issueNowMs >= request.body.expiresAtMs) {
        throw new Error('Trusted signer request expired before durable issuance');
      }
      let launchFloorMs = issueNowMs;
      const issuedResult = TrustedSignerRuntimeIssueResultSchema.parse(
        await this.#runtime.issue({
          request,
          expectedSignerTabId: tabId,
          nowMs: issueNowMs,
        }),
      );
      const issued = issuedResult.record;
      if (
        issued.phase !== 'pending' ||
        issued.expectedSignerTabId !== tabId ||
        issued.request.body.capability !== capability ||
        issued.request.body.requestId !== request.body.requestId ||
        issued.request.requestDigestHex !== request.requestDigestHex ||
        !exactJson(issued.request, request)
      ) {
        throw new Error('Trusted signer runtime issued a different exact request');
      }
      if (
        issuedResult.persistedAtMs < launchFloorMs ||
        issuedResult.persistedAtMs >= request.body.expiresAtMs
      ) {
        throw new Error('Trusted signer runtime persistence receipt is outside launch bounds');
      }
      launchFloorMs = issuedResult.persistedAtMs;
      const issuedCorrelation = this.#nonSecretCorrelation(request, tabId);
      const launchUrl = trustedSignerLaunchUrl({
        signerOrigin: this.#signerOrigin,
        extensionId: this.#extensionId,
        capability,
      });

      // Security ordering: session request persisted, outer non-secret bind
      // persisted, durable ambiguity marker, final current-state assertion,
      // and only then the first signer-origin navigation.
      const outerIssuedReceipt = TrustedSignerPersistenceReceiptSchema.parse(
        await input.persistOuterCorrelation(
          issuedCorrelation,
          TrustedSignerLaunchBoundsSchema.parse({
            notBeforeMs: launchFloorMs,
            expiresAtMs: request.body.expiresAtMs,
          }),
        ),
      );
      if (
        outerIssuedReceipt.persistedAtMs < launchFloorMs ||
        outerIssuedReceipt.persistedAtMs >= request.body.expiresAtMs
      ) {
        throw new Error('Trusted signer outer issuance receipt is outside launch bounds');
      }
      launchFloorMs = outerIssuedReceipt.persistedAtMs;
      const launchAttemptedAtMs = NonnegativeSafeIntegerSchema.parse(this.#now());
      if (launchAttemptedAtMs < launchFloorMs) {
        throw new Error('Trusted signer clock moved backwards before durable launch marking');
      }
      const launchCorrelation = TrustedSignerOuterCorrelationSchema.parse({
        ...issuedCorrelation,
        phase: 'launch_attempted',
        launchAttemptedAtMs,
      }) as LaunchAttemptedTrustedSignerOuterCorrelation;
      launchFloorMs = launchAttemptedAtMs;
      const launchMarkerReceipt = TrustedSignerPersistenceReceiptSchema.parse(
        await input.persistLaunchAttempted(
          launchCorrelation,
          TrustedSignerLaunchBoundsSchema.parse({
            notBeforeMs: launchFloorMs,
            expiresAtMs: request.body.expiresAtMs,
          }),
        ),
      );
      if (
        launchMarkerReceipt.persistedAtMs < launchFloorMs ||
        launchMarkerReceipt.persistedAtMs >= request.body.expiresAtMs
      ) {
        throw new Error('Trusted signer launch marker receipt is outside launch bounds');
      }
      launchFloorMs = launchMarkerReceipt.persistedAtMs;
      const authorizationReceipt = TrustedSignerLaunchAuthorizationReceiptSchema.parse(
        await input.assertBeforeLaunch(
          launchCorrelation,
          request,
          TrustedSignerLaunchBoundsSchema.parse({
            notBeforeMs: launchFloorMs,
            expiresAtMs: request.body.expiresAtMs,
          }),
        ),
      );
      if (
        authorizationReceipt.authorizedAtMs < launchFloorMs ||
        authorizationReceipt.authorizedAtMs >= request.body.expiresAtMs
      ) {
        throw new Error('Trusted signer final authorization receipt is outside launch bounds');
      }
      launchFloorMs = authorizationReceipt.authorizedAtMs;
      const immediatelyBeforeNavigationMs = NonnegativeSafeIntegerSchema.parse(this.#now());
      if (
        immediatelyBeforeNavigationMs < launchFloorMs ||
        immediatelyBeforeNavigationMs >= request.body.expiresAtMs
      ) {
        throw new Error('Trusted signer request expired before signer navigation');
      }
      navigationAttempted = true;
      await this.#tabs.update(tabId, { url: launchUrl, active: true });
      return { correlation: launchCorrelation };
    } catch (error) {
      if (!navigationAttempted) await this.#bestEffortClosePreallocatedTab(tabId);
      throw error;
    }
  }

  async #recoverOutcomeAndValidate(
    input: RecoverTrustedSignerHandoffInput,
    nowMs: number,
    recoveredInput?: TrustedSignerRuntimeTerminalRequest,
  ): Promise<TrustedSignerRuntimeTerminalRequest> {
    const correlation = TrustedSignerOuterCorrelationSchema.parse(input.correlation);
    if (correlation.phase === 'issued') {
      throw new Error('An unlaunched trusted signer request cannot be recovered');
    }
    const recovered =
      recoveredInput ??
      (await this.#runtime.recoverOutcomeForRequest({
        requestId: correlation.requestId,
        requestDigestHex: correlation.requestDigestHex,
        nowMs,
      }));
    if (recovered.expectedSignerTabId !== correlation.expectedSignerTabId) {
      throw new Error('Trusted signer completed in a different preallocated tab');
    }
    const expectedRequest = await this.#createExactRequest({
      requestId: correlation.requestId,
      capability: recovered.capability,
      issuedAtMs: correlation.issuedAtMs,
      expiresAtMs: correlation.expiresAtMs,
      recoveryExpiresAtMs: correlation.recoveryExpiresAtMs,
      context: input.context,
      operation: input.operation,
    });
    const expectedPayloadDigest =
      expectedRequest.body.operation === 'connect' ? null : expectedRequest.body.payloadDigestHex;
    if (
      expectedRequest.requestDigestHex !== correlation.requestDigestHex ||
      expectedRequest.body.operation !== correlation.operation ||
      expectedRequest.body.expectedAddress !== correlation.expectedAddress ||
      expectedPayloadDigest !== correlation.payloadDigestHex ||
      !exactJson(expectedRequest, recovered.request)
    ) {
      throw new Error('Current reviewed command differs from the terminal trusted signer request');
    }
    if (correlation.phase === 'consumed_pending_ack' && recovered.phase !== 'completed') {
      throw new Error('Consumed trusted signer receipt resolves to cancellation');
    }
    if (correlation.phase === 'cancelled_pending_ack' && recovered.phase !== 'cancelled') {
      throw new Error('Cancelled trusted signer receipt resolves to completion');
    }
    if (recovered.phase === 'cancelled') {
      if (
        correlation.phase === 'cancelled_pending_ack' &&
        (correlation.reason !== recovered.reason ||
          correlation.cancelledAtMs !== recovered.cancelledAtMs ||
          correlation.promptStarted !== (recovered.promptStartedAtMs !== null))
      ) {
        throw new Error('Durable cancellation differs from trusted signer terminal state');
      }
      return recovered;
    }
    const result = TrustedSignerResultSchema.parse(recovered.result);
    if (
      result.operation !== correlation.operation ||
      (correlation.expectedAddress !== null && result.address !== correlation.expectedAddress)
    ) {
      throw new Error('Trusted signer result differs from the exact outer correlation');
    }
    return { ...recovered, result };
  }

  async #validateNonSecretCurrentBinding(
    correlation:
      | ConsumedPendingAckTrustedSignerOuterCorrelation
      | CancelledPendingAckTrustedSignerOuterCorrelation,
    input: RecoverTrustedSignerHandoffInput,
  ): Promise<void> {
    // With no session record there is intentionally no capability from which
    // to reproduce the complete request digest. Still strictly parse the
    // caller's current context/operation and compare every correlation field
    // that does not depend on that destroyed secret. The method-level durable
    // outer-record authentication precondition covers the remaining binding.
    const parsed = await this.#createExactRequest({
      requestId: correlation.requestId,
      capability: 'A'.repeat(43),
      issuedAtMs: correlation.issuedAtMs,
      expiresAtMs: correlation.expiresAtMs,
      recoveryExpiresAtMs: correlation.recoveryExpiresAtMs,
      context: input.context,
      operation: input.operation,
    });
    const parsedPayloadDigest =
      parsed.body.operation === 'connect' ? null : parsed.body.payloadDigestHex;
    if (
      parsed.body.operation !== correlation.operation ||
      parsed.body.expectedAddress !== correlation.expectedAddress ||
      parsedPayloadDigest !== correlation.payloadDigestHex
    ) {
      throw new Error('Current reviewed command differs from the durable trusted signer receipt');
    }
  }

  async recoverCompleted(
    input: RecoverTrustedSignerHandoffInput,
    nowMs = this.#now(),
  ): Promise<RecoveredTrustedSignerHandoff> {
    const correlation = TrustedSignerOuterCorrelationSchema.parse(input.correlation);
    const recovered = await this.#recoverOutcomeAndValidate({ ...input, correlation }, nowMs);
    if (correlation.phase === 'issued') {
      throw new Error('An unlaunched trusted signer request cannot be recovered');
    }
    if (recovered.phase !== 'completed') {
      throw new Error('Trusted signer request was cancelled instead of completed');
    }
    if (correlation.phase === 'cancelled_pending_ack') {
      throw new Error('Cancelled trusted signer receipt resolves to completion');
    }
    return { correlation, result: recovered.result };
  }

  async recoverOutcome(
    input: RecoverTrustedSignerHandoffInput,
    nowMs = this.#now(),
  ): Promise<RecoveredTrustedSignerOutcome> {
    const correlation = TrustedSignerOuterCorrelationSchema.parse(input.correlation);
    if (correlation.phase === 'issued') {
      throw new Error('An unlaunched trusted signer request cannot be recovered');
    }
    const recovered = await this.#recoverOutcomeAndValidate({ ...input, correlation }, nowMs);
    if (recovered.phase === 'completed') {
      if (correlation.phase === 'cancelled_pending_ack') {
        throw new Error('Cancelled trusted signer receipt resolves to completion');
      }
      return { status: 'completed', correlation, result: recovered.result };
    }
    if (correlation.phase === 'consumed_pending_ack') {
      throw new Error('Consumed trusted signer receipt resolves to cancellation');
    }
    return {
      status: 'cancelled',
      correlation,
      cancellation: {
        reason: recovered.reason,
        cancelledAtMs: recovered.cancelledAtMs,
        promptStarted: recovered.promptStartedAtMs !== null,
      },
    };
  }

  /**
   * Call only after the outer reviewed workflow has cryptographically validated
   * this exact result (signature, bytes, signer, chain, and command binding) and
   * atomically stored it with consumed_pending_ack. That authenticated durable
   * result is the authority for treating a missing session record as an ACK
   * that succeeded before a worker/browser crash. Missing never prompts,
   * recovers, signs, or sends; it only authorizes outer receipt cleanup.
   */
  async acknowledgeDurablyConsumed(
    input: AcknowledgeTrustedSignerHandoffInput,
    nowMs = this.#now(),
  ): Promise<TrustedSignerHandoffAcknowledgement> {
    const correlation = TrustedSignerOuterCorrelationSchema.parse(input.correlation);
    if (correlation.phase !== 'consumed_pending_ack') {
      throw new Error('Trusted signer handoff was not durably consumed before ACK');
    }
    const expectedResult = TrustedSignerResultSchema.parse(input.expectedResult);
    if (
      expectedResult.operation !== correlation.operation ||
      (correlation.expectedAddress !== null &&
        expectedResult.address !== correlation.expectedAddress)
    ) {
      throw new Error('Authenticated outer result differs from trusted signer correlation');
    }
    await this.#validateNonSecretCurrentBinding(correlation, input);
    if ((await input.confirmDurablyConsumed(correlation, expectedResult)) !== true) {
      throw new Error('Outer trusted signer result is not durably authenticated');
    }
    const recoveredLookup = await this.#runtime.lookupCompletedForRequest({
      requestId: correlation.requestId,
      requestDigestHex: correlation.requestDigestHex,
      nowMs,
    });
    if (recoveredLookup === null) {
      return { status: 'already_absent', result: expectedResult };
    }
    const recovered = await this.#recoverOutcomeAndValidate(
      { ...input, correlation },
      nowMs,
      recoveredLookup,
    );
    if (recovered.phase !== 'completed') {
      throw new Error('Consumed trusted signer receipt resolves to cancellation');
    }
    if (!exactJson(expectedResult, recovered.result)) {
      throw new Error('Persisted outer result differs from trusted signer completion');
    }
    const acknowledged = await this.#runtime.acknowledgeCompletedHandoff({
      capability: recovered.capability,
      claimId: recovered.claimId,
      requestId: recovered.requestId,
      requestDigestHex: recovered.requestDigestHex,
      result: recovered.result,
      nowMs,
    });
    return { status: 'acknowledged', result: acknowledged };
  }

  /**
   * Best-effort session cleanup after an exact cancellation has first been
   * durably terminalized in the authenticated outer workflow. Missing is safe
   * only under that callback proof; it never authorizes a new prompt.
   */
  async acknowledgeDurablyCancelled(
    input: AcknowledgeTrustedSignerCancellationInput,
    nowMs = this.#now(),
  ): Promise<TrustedSignerCancellationAcknowledgement> {
    const correlation = TrustedSignerOuterCorrelationSchema.parse(input.correlation);
    if (correlation.phase !== 'cancelled_pending_ack') {
      throw new Error('Trusted signer cancellation was not durably terminalized before ACK');
    }
    const expectedCancellation: TrustedSignerCancellation = {
      reason: correlation.reason,
      cancelledAtMs: correlation.cancelledAtMs,
      promptStarted: correlation.promptStarted,
    };
    if (!exactJson(expectedCancellation, input.cancellation)) {
      throw new Error('Authenticated outer cancellation differs from its exact receipt');
    }
    await this.#validateNonSecretCurrentBinding(correlation, input);
    if ((await input.confirmDurablyCancelled(correlation, expectedCancellation)) !== true) {
      throw new Error('Outer trusted signer cancellation is not durably authenticated');
    }
    const terminal = await this.#runtime.lookupTerminalForRequest({
      requestId: correlation.requestId,
      requestDigestHex: correlation.requestDigestHex,
      nowMs,
    });
    if (terminal === null) {
      return { status: 'already_absent', cancellation: expectedCancellation };
    }
    const recovered = await this.#recoverOutcomeAndValidate(
      { ...input, correlation },
      nowMs,
      terminal,
    );
    if (recovered.phase !== 'cancelled') {
      throw new Error('Cancelled trusted signer receipt resolves to completion');
    }
    await this.#runtime.acknowledgeCancelledHandoff({
      capability: recovered.capability,
      claimId: recovered.claimId,
      requestId: recovered.requestId,
      requestDigestHex: recovered.requestDigestHex,
      reason: recovered.reason,
      cancelledAtMs: recovered.cancelledAtMs,
      promptStartedAtMs: recovered.promptStartedAtMs,
      nowMs,
    });
    return { status: 'acknowledged', cancellation: expectedCancellation };
  }
}
