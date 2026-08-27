import { TrustedSignerCapabilitySchema } from './protocol.js';
import {
  cancelTrustedSignerCapability,
  claimTrustedSignerCapability,
  completeTrustedSignerCapability,
  issueTrustedSignerCapability,
  markTrustedSignerPromptStarted,
  recoverTrustedSignerCompletedResult,
  TrustedSignerCapabilityRecordSchema,
  type TrustedSignerCapabilityRecord,
} from './state.js';

export { TrustedSignerCapabilityRecordSchema, type TrustedSignerCapabilityRecord };

export interface TrustedSignerCapabilityPersistence {
  read(capability: string): Promise<unknown | null>;
  write(capability: string, record: TrustedSignerCapabilityRecord): Promise<void>;
  remove(capability: string): Promise<void>;
}

// Module-global so accidental duplicate coordinator instances in one MV3
// worker still share the same per-capability critical section.
const CAPABILITY_QUEUES = new Map<string, Promise<void>>();

type IssueInput = Parameters<typeof issueTrustedSignerCapability>[0];
type ClaimInput = Omit<Parameters<typeof claimTrustedSignerCapability>[0], 'record'>;
type PromptStartedInput = Omit<Parameters<typeof markTrustedSignerPromptStarted>[0], 'record'> & {
  capability: string;
};
type CompleteInput = Omit<Parameters<typeof completeTrustedSignerCapability>[0], 'record'> & {
  capability: string;
};
type CancelInput = Omit<Parameters<typeof cancelTrustedSignerCapability>[0], 'record'> & {
  capability: string;
};
type RecoverInput = Omit<Parameters<typeof recoverTrustedSignerCompletedResult>[0], 'record'>;

/**
 * The only package-level mutation API. It serializes every read-transition-write
 * sequence by capability and does not acknowledge a transition until its exact
 * next record has been persisted. Chrome integration must keep one coordinator
 * for the service worker and back it with extension-private storage.session.
 */
export class TrustedSignerCapabilityCoordinator {
  readonly #persistence: TrustedSignerCapabilityPersistence;

  constructor(persistence: TrustedSignerCapabilityPersistence) {
    this.#persistence = persistence;
  }

  async #serialized<Result>(capability: string, operation: () => Promise<Result>): Promise<Result> {
    const key = TrustedSignerCapabilitySchema.parse(capability);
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

  async #read(capability: string): Promise<TrustedSignerCapabilityRecord> {
    const raw = await this.#persistence.read(capability);
    if (raw === null) throw new Error('Trusted signer capability record is unavailable');
    const record = TrustedSignerCapabilityRecordSchema.parse(raw);
    if (record.request.body.capability !== capability) {
      throw new Error('Trusted signer storage key differs from its exact capability');
    }
    return record;
  }

  async issue(input: IssueInput): Promise<TrustedSignerCapabilityRecord> {
    const capability = TrustedSignerCapabilitySchema.parse(input.request.body.capability);
    return this.#serialized(capability, async () => {
      if ((await this.#persistence.read(capability)) !== null) {
        throw new Error('Trusted signer capability already exists');
      }
      const record = await issueTrustedSignerCapability(input);
      await this.#persistence.write(capability, record);
      return record;
    });
  }

  async claim(input: ClaimInput): Promise<TrustedSignerCapabilityRecord> {
    const capability = TrustedSignerCapabilitySchema.parse(input.capability);
    return this.#serialized(capability, async () => {
      const record = await this.#read(capability);
      const next = claimTrustedSignerCapability({ ...input, record });
      await this.#persistence.write(capability, next);
      return next;
    });
  }

  async markPromptStarted(input: PromptStartedInput): Promise<TrustedSignerCapabilityRecord> {
    const capability = TrustedSignerCapabilitySchema.parse(input.capability);
    return this.#serialized(capability, async () => {
      const record = await this.#read(capability);
      const next = markTrustedSignerPromptStarted({ ...input, record });
      await this.#persistence.write(capability, next);
      return next;
    });
  }

  async complete(input: CompleteInput): Promise<TrustedSignerCapabilityRecord> {
    const capability = TrustedSignerCapabilitySchema.parse(input.capability);
    return this.#serialized(capability, async () => {
      const record = await this.#read(capability);
      const next = completeTrustedSignerCapability({ ...input, record });
      if (next.revision !== record.revision) await this.#persistence.write(capability, next);
      return next;
    });
  }

  async cancel(input: CancelInput): Promise<TrustedSignerCapabilityRecord> {
    const capability = TrustedSignerCapabilitySchema.parse(input.capability);
    return this.#serialized(capability, async () => {
      const record = await this.#read(capability);
      const next = cancelTrustedSignerCapability({ ...input, record });
      await this.#persistence.write(capability, next);
      return next;
    });
  }

  async recoverCompleted(input: RecoverInput) {
    const capability = TrustedSignerCapabilitySchema.parse(input.capability);
    return this.#serialized(capability, async () => {
      const record = await this.#read(capability);
      return recoverTrustedSignerCompletedResult({ ...input, record });
    });
  }

  async purgeExpired(capability: string, nowMs: number): Promise<boolean> {
    const key = TrustedSignerCapabilitySchema.parse(capability);
    return this.#serialized(key, async () => {
      const record = await this.#read(key);
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
        throw new Error('Trusted signer purge time must be a nonnegative safe integer');
      }
      const purgeAtMs =
        record.phase === 'completed' ||
        record.phase === 'prompt_started' ||
        (record.phase === 'cancelled' && record.promptStartedAtMs !== null)
          ? record.request.body.recoveryExpiresAtMs
          : record.request.body.expiresAtMs;
      if (nowMs < purgeAtMs) return false;
      await this.#persistence.remove(key);
      return true;
    });
  }
}
