import {
  parseTrustedSignerOrigin,
  trustedSignerResumeDigest,
  TrustedSignerCapabilitySchema,
  TrustedSignerExtensionIdSchema,
  validatePersistedTrustedSignerRequest,
} from './protocol.js';
import {
  cancelTrustedSignerCapability,
  claimTrustedSignerCapability,
  completeTrustedSignerCapability,
  issueTrustedSignerCapability,
  markTrustedSignerPromptStarted,
  redeemTrustedSignerLaunchFragment,
  recoverTrustedSignerCompletedResult,
  trustedSignerCapabilityPurgeAtMs,
  TrustedSignerCapabilityRecordSchema,
  validateTrustedSignerCapabilityRecordState,
  verifyTrustedSignerCancelledHandoff,
  verifyTrustedSignerCompletedHandoff,
  type TrustedSignerCapabilityRecord,
} from './state.js';

export { TrustedSignerCapabilityRecordSchema, type TrustedSignerCapabilityRecord };

export interface TrustedSignerCapabilityPersistenceEntry {
  /** Logical capability key. Persistence-specific namespace prefixes stay hidden. */
  key: string;
  value: unknown;
}

export interface TrustedSignerCapabilityPersistence {
  read(capability: string): Promise<unknown | null>;
  list(): Promise<readonly TrustedSignerCapabilityPersistenceEntry[]>;
  write(capability: string, record: TrustedSignerCapabilityRecord): Promise<void>;
  remove(capability: string): Promise<void>;
}

export interface TrustedSignerCapabilityCoordinatorBinding {
  signerOrigin: string;
  extensionId: string;
  allowDevelopmentLoopback?: boolean;
}

export type TrustedSignerClaimedCapabilityRecord = Extract<
  TrustedSignerCapabilityRecord,
  { phase: 'claimed' }
>;
export type TrustedSignerPromptStartedCapabilityRecord = Extract<
  TrustedSignerCapabilityRecord,
  { phase: 'prompt_started' }
>;

export interface TrustedSignerPromptStartAuthorizationContext {
  /** The persisted, validated claimed record that is about to transition. */
  readonly current: TrustedSignerClaimedCapabilityRecord;
  /** The validated prompt-started record that will be persisted on success. */
  readonly next: TrustedSignerPromptStartedCapabilityRecord;
}

/**
 * Re-authorizes live provider-time state immediately before PROMPT_STARTED is
 * persisted and acknowledged. Throw or reject to deny the transition.
 */
export type TrustedSignerPromptStartAuthorizer = (
  context: TrustedSignerPromptStartAuthorizationContext,
) => void | Promise<void>;

export interface TrustedSignerCapabilityCoordinatorOptions {
  authorizePromptStart?: TrustedSignerPromptStartAuthorizer;
  /** Fresh monotonic-enough wall clock used for the final inclusive TTL gate. */
  now?: () => number;
}

export type TrustedSignerStoredCapabilityInspection =
  | { status: 'missing'; key: string }
  | { status: 'malformed'; key: string }
  | { status: 'valid'; key: string; record: TrustedSignerCapabilityRecord };

export interface TrustedSignerCapabilityPurgeReport {
  scanned: number;
  removedMalformed: number;
  removedExpired: number;
  retained: number;
  disappeared: number;
}

// Module-global so accidental duplicate coordinator instances in one MV3
// worker still share the same per-capability critical section.
const CAPABILITY_QUEUES = new Map<string, Promise<void>>();

// A denied authorizer deliberately leaves the durable phase claimed. Track an
// admitted prompt-start attempt separately so another call that was already
// concurrent cannot run the authorizer again after that denial. A later call
// made after the first settles remains an explicit retry.
const ACTIVE_PROMPT_START_ATTEMPTS = new Set<string>();

export type TrustedSignerCapabilityIssueInput = Parameters<typeof issueTrustedSignerCapability>[0];
export type TrustedSignerCapabilityClaimInput = Omit<
  Parameters<typeof claimTrustedSignerCapability>[0],
  'record'
>;
export type TrustedSignerCapabilityRedeemInput = Omit<
  Parameters<typeof redeemTrustedSignerLaunchFragment>[0],
  'record' | 'resumeDigestHex'
>;
export type TrustedSignerCapabilityPromptStartedInput = Omit<
  Parameters<typeof markTrustedSignerPromptStarted>[0],
  'record'
> & { capability: string };
export type TrustedSignerCapabilityCompleteInput = Omit<
  Parameters<typeof completeTrustedSignerCapability>[0],
  'record'
> & { capability: string };
export type TrustedSignerCapabilityCancelInput = Omit<
  Parameters<typeof cancelTrustedSignerCapability>[0],
  'record'
> & { capability: string };
export type TrustedSignerCapabilityRecoverInput = Omit<
  Parameters<typeof recoverTrustedSignerCompletedResult>[0],
  'record'
>;
export type TrustedSignerCompletedHandoffAcknowledgementInput = Omit<
  Parameters<typeof verifyTrustedSignerCompletedHandoff>[0],
  'record'
>;
export type TrustedSignerCancelledHandoffAcknowledgementInput = Omit<
  Parameters<typeof verifyTrustedSignerCancelledHandoff>[0],
  'record'
>;

/**
 * The only package-level mutation API. It serializes every read-transition-write
 * sequence by capability and does not acknowledge a transition until its exact
 * next record has been persisted. Chrome integration must keep one coordinator
 * for the service worker and back it with extension-private storage.session.
 */
export class TrustedSignerCapabilityCoordinator {
  readonly #persistence: TrustedSignerCapabilityPersistence;
  readonly #binding: TrustedSignerCapabilityCoordinatorBinding;
  readonly #authorizePromptStart: TrustedSignerPromptStartAuthorizer | undefined;
  readonly #now: (() => number) | undefined;

  constructor(
    persistence: TrustedSignerCapabilityPersistence,
    binding: TrustedSignerCapabilityCoordinatorBinding,
    options: TrustedSignerCapabilityCoordinatorOptions = {},
  ) {
    this.#persistence = persistence;
    this.#authorizePromptStart = options.authorizePromptStart;
    this.#now = options.now;
    if (this.#authorizePromptStart !== undefined && this.#now === undefined) {
      throw new Error('Trusted signer prompt authorization requires a fresh clock');
    }
    this.#binding = {
      signerOrigin: parseTrustedSignerOrigin(
        binding.signerOrigin,
        binding.allowDevelopmentLoopback === undefined
          ? {}
          : { allowDevelopmentLoopback: binding.allowDevelopmentLoopback },
      ),
      extensionId: TrustedSignerExtensionIdSchema.parse(binding.extensionId),
      ...(binding.allowDevelopmentLoopback === undefined
        ? {}
        : { allowDevelopmentLoopback: binding.allowDevelopmentLoopback }),
    };
  }

  async #serializedStorageKey<Result>(
    key: string,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const previous = CAPABILITY_QUEUES.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(
      () => gate,
      () => gate,
    );
    CAPABILITY_QUEUES.set(key, tail);
    await previous.catch(() => {
      // A failed earlier operation must not poison later serialized recovery.
    });
    try {
      return await operation();
    } finally {
      release();
      if (CAPABILITY_QUEUES.get(key) === tail) CAPABILITY_QUEUES.delete(key);
    }
  }

  async #serialized<Result>(capability: string, operation: () => Promise<Result>): Promise<Result> {
    return this.#serializedStorageKey(TrustedSignerCapabilitySchema.parse(capability), operation);
  }

  async #inspectRaw(key: string): Promise<TrustedSignerStoredCapabilityInspection> {
    const raw = await this.#persistence.read(key);
    if (raw === null) return { status: 'missing', key };
    try {
      const parsed = TrustedSignerCapabilityRecordSchema.safeParse(raw);
      if (!parsed.success || parsed.data.request.body.capability !== key) {
        return { status: 'malformed', key };
      }
      const request = await validatePersistedTrustedSignerRequest(
        parsed.data.request,
        this.#binding,
      );
      if (
        parsed.data.phase !== 'pending' &&
        parsed.data.resumeDigestHex !==
          (await trustedSignerResumeDigest(parsed.data.request.body.capability))
      ) {
        return { status: 'malformed', key };
      }
      const record = validateTrustedSignerCapabilityRecordState({ ...parsed.data, request });
      return {
        status: 'valid',
        key,
        record,
      };
    } catch {
      return { status: 'malformed', key };
    }
  }

  async #readRequired(capability: string): Promise<TrustedSignerCapabilityRecord> {
    const inspected = await this.#inspectRaw(capability);
    if (inspected.status === 'missing') {
      throw new Error('Trusted signer capability record is unavailable');
    }
    if (inspected.status === 'malformed') {
      throw new Error('Trusted signer capability record is malformed or stored under another key');
    }
    return inspected.record;
  }

  async #listedKeys(): Promise<string[]> {
    const entries = await this.#persistence.list();
    if (!Array.isArray(entries)) {
      throw new Error('Trusted signer persistence list returned an invalid collection');
    }
    const keys = new Set<string>();
    for (const entry of entries) {
      if (
        typeof entry !== 'object' ||
        entry === null ||
        !('key' in entry) ||
        typeof entry.key !== 'string'
      ) {
        throw new Error('Trusted signer persistence list returned an invalid entry');
      }
      keys.add(entry.key);
    }
    return [...keys].sort();
  }

  async issue(input: TrustedSignerCapabilityIssueInput): Promise<TrustedSignerCapabilityRecord> {
    const capability = TrustedSignerCapabilitySchema.parse(input.request.body.capability);
    const inputSignerOrigin = parseTrustedSignerOrigin(
      input.signerOrigin,
      input.allowDevelopmentLoopback === undefined
        ? {}
        : { allowDevelopmentLoopback: input.allowDevelopmentLoopback },
    );
    if (
      inputSignerOrigin !== this.#binding.signerOrigin ||
      TrustedSignerExtensionIdSchema.parse(input.extensionId) !== this.#binding.extensionId
    ) {
      throw new Error('Trusted signer issue input differs from the coordinator binding');
    }
    return this.#serialized(capability, async () => {
      if ((await this.#persistence.read(capability)) !== null) {
        throw new Error('Trusted signer capability already exists');
      }
      const record = await issueTrustedSignerCapability({
        ...input,
        signerOrigin: this.#binding.signerOrigin,
        extensionId: this.#binding.extensionId,
        ...(this.#binding.allowDevelopmentLoopback === undefined
          ? {}
          : { allowDevelopmentLoopback: this.#binding.allowDevelopmentLoopback }),
      });
      await this.#persistence.write(capability, record);
      return record;
    });
  }

  async redeem(input: TrustedSignerCapabilityRedeemInput): Promise<TrustedSignerCapabilityRecord> {
    const capability = TrustedSignerCapabilitySchema.parse(input.capability);
    return this.#serialized(capability, async () => {
      const record = await this.#readRequired(capability);
      const next = redeemTrustedSignerLaunchFragment({
        ...input,
        record,
        resumeDigestHex: await trustedSignerResumeDigest(capability),
      });
      if (next.revision !== record.revision) await this.#persistence.write(capability, next);
      return next;
    });
  }

  async claim(input: TrustedSignerCapabilityClaimInput): Promise<TrustedSignerCapabilityRecord> {
    const capability = TrustedSignerCapabilitySchema.parse(input.capability);
    return this.#serialized(capability, async () => {
      const record = await this.#readRequired(capability);
      const next = claimTrustedSignerCapability({ ...input, record });
      await this.#persistence.write(capability, next);
      return next;
    });
  }

  async markPromptStarted(
    input: TrustedSignerCapabilityPromptStartedInput,
  ): Promise<TrustedSignerCapabilityRecord> {
    const capability = TrustedSignerCapabilitySchema.parse(input.capability);
    if (this.#authorizePromptStart === undefined) {
      return this.#serialized(capability, async () => {
        const record = await this.#readRequired(capability);
        const next = markTrustedSignerPromptStarted({ ...input, record });
        await this.#persistence.write(capability, next);
        return next;
      });
    }
    if (ACTIVE_PROMPT_START_ATTEMPTS.has(capability)) {
      throw new Error('Trusted signer prompt start is already being authorized');
    }
    ACTIVE_PROMPT_START_ATTEMPTS.add(capability);
    try {
      // Validate and snapshot under the capability queue, but release that
      // queue before the outer-workflow authorizer takes its own serial lock.
      // Recovery paths acquire the workflow lock before this capability queue;
      // holding both in the opposite order would deadlock.
      const snapshot = await this.#serialized(capability, async () => {
        const record = await this.#readRequired(capability);
        const next = markTrustedSignerPromptStarted({ ...input, record });
        const current = TrustedSignerCapabilityRecordSchema.parse(record);
        const promptStarted = TrustedSignerCapabilityRecordSchema.parse(next);
        if (current.phase !== 'claimed' || promptStarted.phase !== 'prompt_started') {
          throw new Error('Trusted signer prompt authorization transition invariant failed');
        }
        return { current, next: promptStarted } as const;
      });
      const authorizationCurrent = TrustedSignerCapabilityRecordSchema.parse(snapshot.current);
      const authorizationNext = TrustedSignerCapabilityRecordSchema.parse(snapshot.next);
      if (
        authorizationCurrent.phase !== 'claimed' ||
        authorizationNext.phase !== 'prompt_started'
      ) {
        throw new Error('Trusted signer prompt authorization copy invariant failed');
      }
      await this.#authorizePromptStart({
        // Give the authorizer independent parsed copies; neither callback
        // mutation nor its workflow lock can alter the internal CAS snapshot.
        current: authorizationCurrent,
        next: authorizationNext,
      });
      return await this.#serialized(capability, async () => {
        const record = await this.#readRequired(capability);
        if (JSON.stringify(record) !== JSON.stringify(snapshot.current)) {
          throw new Error('Trusted signer capability changed during prompt authorization');
        }
        const finalNowMs = this.#now?.();
        if (
          finalNowMs === undefined ||
          !Number.isSafeInteger(finalNowMs) ||
          finalNowMs < input.nowMs ||
          finalNowMs >= record.request.body.expiresAtMs
        ) {
          throw new Error('Trusted signer request expired during prompt authorization');
        }
        const next = markTrustedSignerPromptStarted({ ...input, record });
        await this.#persistence.write(capability, next);
        return next;
      });
    } finally {
      ACTIVE_PROMPT_START_ATTEMPTS.delete(capability);
    }
  }

  async complete(
    input: TrustedSignerCapabilityCompleteInput,
  ): Promise<TrustedSignerCapabilityRecord> {
    const capability = TrustedSignerCapabilitySchema.parse(input.capability);
    return this.#serialized(capability, async () => {
      const record = await this.#readRequired(capability);
      const next = completeTrustedSignerCapability({ ...input, record });
      if (next.revision !== record.revision) await this.#persistence.write(capability, next);
      return next;
    });
  }

  async cancel(input: TrustedSignerCapabilityCancelInput): Promise<TrustedSignerCapabilityRecord> {
    const capability = TrustedSignerCapabilitySchema.parse(input.capability);
    return this.#serialized(capability, async () => {
      const record = await this.#readRequired(capability);
      const next = cancelTrustedSignerCapability({ ...input, record });
      await this.#persistence.write(capability, next);
      return next;
    });
  }

  async recoverCompleted(input: TrustedSignerCapabilityRecoverInput) {
    const capability = TrustedSignerCapabilitySchema.parse(input.capability);
    return this.#serialized(capability, async () => {
      const record = await this.#readRequired(capability);
      return recoverTrustedSignerCompletedResult({ ...input, record });
    });
  }

  /**
   * Downstream-only deletion acknowledgement. The caller must first perform
   * every workflow-specific exact-byte, signature, signer, and chain check and
   * consume the result. Equality here is not cryptographic authentication and
   * this method must never be exposed as an external-message transition.
   */
  async acknowledgeCompletedHandoff(input: TrustedSignerCompletedHandoffAcknowledgementInput) {
    const capability = TrustedSignerCapabilitySchema.parse(input.capability);
    return this.#serialized(capability, async () => {
      const record = await this.#readRequired(capability);
      const result = verifyTrustedSignerCompletedHandoff({ ...input, record });
      await this.#persistence.remove(capability);
      return result;
    });
  }

  /** Downstream-only exact cancellation acknowledgement and bounded cleanup. */
  async acknowledgeCancelledHandoff(input: TrustedSignerCancelledHandoffAcknowledgementInput) {
    const capability = TrustedSignerCapabilitySchema.parse(input.capability);
    return this.#serialized(capability, async () => {
      const record = await this.#readRequired(capability);
      verifyTrustedSignerCancelledHandoff({ ...input, record });
      await this.#persistence.remove(capability);
    });
  }

  async readStored(capability: string): Promise<TrustedSignerStoredCapabilityInspection> {
    const key = TrustedSignerCapabilitySchema.parse(capability);
    return this.#serialized(key, () => this.#inspectRaw(key));
  }

  async listStored(): Promise<TrustedSignerStoredCapabilityInspection[]> {
    const inspections: TrustedSignerStoredCapabilityInspection[] = [];
    for (const key of await this.#listedKeys()) {
      const inspected = await this.#serializedStorageKey(key, () => this.#inspectRaw(key));
      if (inspected.status !== 'missing') inspections.push(inspected);
    }
    return inspections;
  }

  async purgeMalformedOrExpired(nowMs: number): Promise<TrustedSignerCapabilityPurgeReport> {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
      throw new Error('Trusted signer purge time must be a nonnegative safe integer');
    }
    const keys = await this.#listedKeys();
    const report: TrustedSignerCapabilityPurgeReport = {
      scanned: keys.length,
      removedMalformed: 0,
      removedExpired: 0,
      retained: 0,
      disappeared: 0,
    };
    for (const key of keys) {
      const outcome = await this.#serializedStorageKey(key, async () => {
        const inspected = await this.#inspectRaw(key);
        if (inspected.status === 'missing') return 'disappeared' as const;
        if (inspected.status === 'malformed') {
          await this.#persistence.remove(key);
          return 'removedMalformed' as const;
        }
        if (nowMs >= trustedSignerCapabilityPurgeAtMs(inspected.record)) {
          await this.#persistence.remove(key);
          return 'removedExpired' as const;
        }
        return 'retained' as const;
      });
      report[outcome] += 1;
    }
    return report;
  }

  async purgeExpired(capability: string, nowMs: number): Promise<boolean> {
    const key = TrustedSignerCapabilitySchema.parse(capability);
    return this.#serialized(key, async () => {
      const record = await this.#readRequired(key);
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
        throw new Error('Trusted signer purge time must be a nonnegative safe integer');
      }
      const purgeAtMs = trustedSignerCapabilityPurgeAtMs(record);
      if (nowMs < purgeAtMs) return false;
      await this.#persistence.remove(key);
      return true;
    });
  }
}
