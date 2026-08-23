import { describe, expect, it } from 'vitest';

import { FixedWindowRateLimiter } from './rate-limit.js';

describe('FixedWindowRateLimiter', () => {
  it('consumes multiple dimensions atomically', () => {
    const limiter = new FixedWindowRateLimiter({ limit: 1, windowMs: 1_000, now: () => 0 });
    limiter.consumeMany(['ip:a', 'maker:a', 'asset:a']);

    expect(() => limiter.consumeMany(['ip:b', 'maker:a'])).toThrowError(
      expect.objectContaining({ code: 'RATE_LIMITED' }),
    );
    // The rejected operation must not consume ip:b.
    expect(() => limiter.consume('ip:b')).not.toThrow();
  });

  it('sweeps expired keys and bounds active-key memory', () => {
    let now = 0;
    const limiter = new FixedWindowRateLimiter({
      limit: 2,
      windowMs: 100,
      maxKeys: 2,
      now: () => now,
    });
    limiter.consume('a');
    limiter.consume('b');
    expect(() => limiter.consume('c')).toThrowError(
      expect.objectContaining({ code: 'RATE_LIMITED' }),
    );

    now = 100;
    expect(() => limiter.consume('c')).not.toThrow();
  });

  it('rejects invalid limiter configuration and empty keys', () => {
    expect(() => new FixedWindowRateLimiter({ limit: 0, windowMs: 1 })).toThrow();
    expect(() => new FixedWindowRateLimiter({ limit: 1, windowMs: 0 })).toThrow();
    const limiter = new FixedWindowRateLimiter({ limit: 1, windowMs: 1 });
    expect(() => limiter.consumeMany([])).toThrow();
  });
});
