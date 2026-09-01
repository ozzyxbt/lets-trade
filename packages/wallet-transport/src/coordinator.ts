import {
  parseTrustedSignerOrigin,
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
  recoverTrustedSignerCompletedResult,
  trustedSignerCapabilityPurgeAtMs,
  TrustedSignerCapabilityRecordSchema,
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

export type TrustedSignerCapabilityIssueInput = Parameters<typeof issueTrustedSignerCapability>[0];
export type TrustedSignerCapabilityClaimInput = Omit<
  Parameters<typeof claimTrustedSignerCapability>[0],
  'record'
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

  constructor(
    persistence: TrustedSignerCapabilityPersistence,
    binding: TrustedSignerCapabilityCoordinatorBinding,
  ) {
    this.#persistence = persistence;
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
      return {
        status: 'valid',
        key,
        record: TrustedSignerCapabilityRecordSchema.parse({ ...parsed.data, request }),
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
    return this.#serialized(capability, async () => {
      const record = await this.#readRequired(capability);
      const next = markTrustedSignerPromptStarted({ ...input, record });
      await this.#persistence.write(capability, next);
      return next;
    });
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
