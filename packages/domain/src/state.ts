import { z } from 'zod';

import { I64InputSchema } from './integers.js';

/** `failed` is deliberately absent: failure belongs to a fill-attempt record. */
export const OfferStateSchema = z.enum([
  'draft',
  'open',
  'fill_pending',
  'accepted',
  'stale',
  'expired',
  'cancelled',
  'settled',
]);

export type OfferState = z.infer<typeof OfferStateSchema>;

/**
 * Deterministic precedence for merging concurrent API/indexer observations.
 * Confirmed chain outcomes outrank projections; settled is always strongest.
 */
export const OFFER_STATE_PRECEDENCE = Object.freeze({
  draft: 0,
  open: 10,
  fill_pending: 20,
  accepted: 30,
  stale: 40,
  expired: 50,
  cancelled: 60,
  settled: 100,
} satisfies Readonly<Record<OfferState, number>>);

export function compareOfferStatePrecedence(left: OfferState, right: OfferState): number {
  return OFFER_STATE_PRECEDENCE[left] - OFFER_STATE_PRECEDENCE[right];
}

export function resolveOfferState(current: OfferState, observed: OfferState): OfferState {
  OfferStateSchema.parse(current);
  OfferStateSchema.parse(observed);
  return compareOfferStatePrecedence(observed, current) > 0 ? observed : current;
}

export function resolveOfferStates(states: readonly [OfferState, ...OfferState[]]): OfferState {
  return states.reduce(resolveOfferState);
}

export function isExpiredAt(expiryUnix: string | bigint, chainUnix: string | bigint): boolean {
  const expiry = BigInt(I64InputSchema.parse(expiryUnix));
  const now = BigInt(I64InputSchema.parse(chainUnix));
  return now >= expiry;
}

export function projectExpiryState(
  current: OfferState,
  expiryUnix: string | bigint,
  chainUnix: string | bigint,
): OfferState {
  if (current === 'settled' || current === 'cancelled') return current;
  return isExpiredAt(expiryUnix, chainUnix) ? resolveOfferState(current, 'expired') : current;
}

export type FailedAttemptValidity = 'valid' | 'stale' | 'expired' | 'cancelled';

/**
 * A failed settlement attempt is not a terminal offer state. Fresh validity
 * decides whether the projection returns to open or a concrete invalid state.
 */
export function stateAfterFailedFillAttempt(validity: FailedAttemptValidity): OfferState {
  return validity === 'valid' ? 'open' : validity;
}
