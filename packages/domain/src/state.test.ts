import { describe, expect, it } from 'vitest';

import {
  OFFER_STATE_PRECEDENCE,
  OfferStateSchema,
  isExpiredAt,
  projectExpiryState,
  resolveOfferState,
  resolveOfferStates,
  stateAfterFailedFillAttempt,
  type OfferState,
} from './state.js';

describe('offer presentation state', () => {
  it('does not model failed attempts as terminal offers', () => {
    expect(OfferStateSchema.safeParse('failed').success).toBe(false);
    expect(stateAfterFailedFillAttempt('valid')).toBe('open');
    expect(stateAfterFailedFillAttempt('stale')).toBe('stale');
  });

  it('uses deterministic monotonic precedence for concurrent observations', () => {
    const states = Object.keys(OFFER_STATE_PRECEDENCE) as OfferState[];
    for (const left of states) {
      for (const right of states) {
        const expected =
          OFFER_STATE_PRECEDENCE[right] > OFFER_STATE_PRECEDENCE[left] ? right : left;
        expect(resolveOfferState(left, right)).toBe(expected);
      }
    }
    expect(resolveOfferStates(['open', 'cancelled', 'accepted', 'settled', 'stale'])).toBe(
      'settled',
    );
  });

  it('treats chain time equal to expiry as expired', () => {
    expect(isExpiredAt('100', '99')).toBe(false);
    expect(isExpiredAt('100', '100')).toBe(true);
    expect(projectExpiryState('open', '100', '100')).toBe('expired');
    expect(projectExpiryState('settled', '100', '100')).toBe('settled');
    expect(projectExpiryState('cancelled', '100', '100')).toBe('cancelled');
  });
});
