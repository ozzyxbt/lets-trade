import { ApiError } from './errors.js';

type Counter = { count: number; resetAtMs: number };

export type FixedWindowRateLimiterOptions = {
  readonly limit: number;
  readonly windowMs: number;
  /** Hard memory bound for distinct active keys in this process. */
  readonly maxKeys?: number;
  readonly now?: () => number;
};

/** Single-process MVP limiter. Put a trusted proxy limit in front of multi-replica deployments. */
export class FixedWindowRateLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #maxKeys: number;
  readonly #now: () => number;
  readonly #counters = new Map<string, Counter>();
  #operations = 0;

  public constructor(options: FixedWindowRateLimiterOptions) {
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
      throw new Error('Rate-limit count must be a positive safe integer');
    }
    if (!Number.isSafeInteger(options.windowMs) || options.windowMs < 1) {
      throw new Error('Rate-limit window must be a positive safe integer');
    }
    if (
      options.maxKeys !== undefined &&
      (!Number.isSafeInteger(options.maxKeys) || options.maxKeys < 1)
    ) {
      throw new Error('Rate-limit key capacity must be a positive safe integer');
    }
    this.#limit = options.limit;
    this.#windowMs = options.windowMs;
    this.#maxKeys = options.maxKeys ?? 10_000;
    this.#now = options.now ?? Date.now;
  }

  public consume(key: string): void {
    this.consumeMany([key]);
  }

  /** Atomically consumes every independent dimension or none of them. */
  public consumeMany(keys: readonly string[]): void {
    const uniqueKeys = [...new Set(keys)];
    if (uniqueKeys.length === 0 || uniqueKeys.some((key) => key.length === 0)) {
      throw new Error('At least one non-empty rate-limit key is required');
    }
    const now = this.#now();
    this.#operations += 1;
    if (this.#operations % 64 === 0) this.#sweepExpired(now);

    for (const key of uniqueKeys) {
      const existing = this.#counters.get(key);
      if (existing !== undefined && existing.resetAtMs > now && existing.count >= this.#limit) {
        this.#throwLimited(existing.resetAtMs, now);
      }
    }

    let newKeyCount = uniqueKeys.filter((key) => !this.#counters.has(key)).length;
    if (this.#counters.size + newKeyCount > this.#maxKeys) {
      this.#sweepExpired(now);
      newKeyCount = uniqueKeys.filter((key) => !this.#counters.has(key)).length;
      if (this.#counters.size + newKeyCount > this.#maxKeys) {
        this.#throwLimited(now + this.#windowMs, now);
      }
    }

    for (const key of uniqueKeys) {
      const existing = this.#counters.get(key);
      if (existing === undefined || existing.resetAtMs <= now) {
        this.#counters.set(key, { count: 1, resetAtMs: now + this.#windowMs });
      } else {
        existing.count += 1;
      }
    }
  }

  #sweepExpired(now: number): void {
    for (const [key, counter] of this.#counters) {
      if (counter.resetAtMs <= now) this.#counters.delete(key);
    }
  }

  #throwLimited(resetAtMs: number, now: number): never {
    throw new ApiError({
      code: 'RATE_LIMITED',
      message: 'Too many offer publication attempts for this rate-limit dimension.',
      statusCode: 429,
      retryable: true,
      details: { retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - now) / 1000)) },
    });
  }
}
