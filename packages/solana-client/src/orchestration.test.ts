import { encodeBase58 } from '@desk/domain';
import { describe, expect, it } from 'vitest';

import {
  createTransactionOrchestrationState,
  digestTransactionBytes,
  getTransactionOrchestrationAction,
  parseTransactionOrchestrationState,
  rebuildTransactionOrchestration,
  reduceTransactionOrchestration,
  type TransactionOrchestrationState,
} from './orchestration.js';
import { key } from './test-fixtures.js';

const UNSIGNED_DIGEST = 'aa'.repeat(32);
const SIGNED_DIGEST = 'bb'.repeat(32);
const FRESH_DIGEST = 'cc'.repeat(32);
const BLOCKHASH = key(80).toBase58();
const FRESH_BLOCKHASH = key(81).toBase58();
const SIGNATURE = encodeBase58(new Uint8Array(64).fill(7));

function initial(
  overrides: Partial<Parameters<typeof createTransactionOrchestrationState>[0]> = {},
) {
  return createTransactionOrchestrationState({
    operationId: 'accept:offer-hash',
    operation: 'accept',
    unsignedTransactionDigest: UNSIGNED_DIGEST,
    recentBlockhash: BLOCKHASH,
    lastValidBlockHeight: 110,
    ...overrides,
  });
}

function signedState(): TransactionOrchestrationState {
  let state = initial();
  state = reduceTransactionOrchestration(state, {
    type: 'simulation_succeeded',
    unsignedTransactionDigest: UNSIGNED_DIGEST,
    unitsConsumed: 321_000,
  });
  return reduceTransactionOrchestration(state, {
    type: 'wallet_signed',
    unsignedTransactionDigest: UNSIGNED_DIGEST,
    recentBlockhash: BLOCKHASH,
    signedTransactionDigest: SIGNED_DIGEST,
    signature: SIGNATURE,
  });
}

describe('persistent transaction orchestration', () => {
  it('requires simulation, exact signing, exact send, and finalized confirmation in order', () => {
    let state = initial();
    expect(getTransactionOrchestrationAction(state)).toEqual({
      kind: 'simulate_exact_unsigned_transaction',
      unsignedTransactionDigest: UNSIGNED_DIGEST,
    });
    state = reduceTransactionOrchestration(state, {
      type: 'simulation_succeeded',
      unsignedTransactionDigest: UNSIGNED_DIGEST,
      unitsConsumed: 321_000,
    });
    expect(getTransactionOrchestrationAction(state)).toMatchObject({
      kind: 'request_wallet_signature',
      recentBlockhash: BLOCKHASH,
    });
    state = reduceTransactionOrchestration(state, {
      type: 'wallet_signed',
      unsignedTransactionDigest: UNSIGNED_DIGEST,
      recentBlockhash: BLOCKHASH,
      signedTransactionDigest: SIGNED_DIGEST,
      signature: SIGNATURE,
    });
    expect(getTransactionOrchestrationAction(state)).toMatchObject({
      kind: 'send_exact_signed_transaction',
      attempt: 1,
      signedTransactionDigest: SIGNED_DIGEST,
    });
    state = reduceTransactionOrchestration(state, {
      type: 'send_result',
      signedTransactionDigest: SIGNED_DIGEST,
      signature: SIGNATURE,
      outcome: 'accepted',
    });
    expect(getTransactionOrchestrationAction(state)).toEqual({
      kind: 'poll_finalized_signature',
      signature: SIGNATURE,
    });
    state = reduceTransactionOrchestration(state, {
      type: 'confirmation_observed',
      signature: SIGNATURE,
      blockHeight: 105,
      status: 'confirmed',
    });
    expect(state.phase).toBe('confirming');
    state = reduceTransactionOrchestration(state, {
      type: 'confirmation_observed',
      signature: SIGNATURE,
      blockHeight: 106,
      status: 'finalized',
    });
    expect(getTransactionOrchestrationAction(state)).toEqual({
      kind: 'complete',
      signature: SIGNATURE,
    });
    expect(() =>
      reduceTransactionOrchestration(state, {
        type: 'block_height_observed',
        blockHeight: 107,
      }),
    ).toThrowError(expect.objectContaining({ code: 'INTENT_MISMATCH' }));
  });

  it('retries only the exact same signed bytes and resolves ambiguous sends before rebuilding', () => {
    let state = signedState();
    state = reduceTransactionOrchestration(state, {
      type: 'send_result',
      signedTransactionDigest: SIGNED_DIGEST,
      signature: SIGNATURE,
      outcome: 'ambiguous',
    });
    state = reduceTransactionOrchestration(state, {
      type: 'confirmation_observed',
      signature: SIGNATURE,
      blockHeight: 105,
      status: 'not_found',
    });
    expect(state.phase).toBe('awaiting_send');
    expect(getTransactionOrchestrationAction(state)).toMatchObject({
      kind: 'send_exact_signed_transaction',
      signedTransactionDigest: SIGNED_DIGEST,
      signature: SIGNATURE,
      attempt: 2,
    });
    expect(() =>
      reduceTransactionOrchestration(state, {
        type: 'send_result',
        signedTransactionDigest: FRESH_DIGEST,
        signature: SIGNATURE,
        outcome: 'accepted',
      }),
    ).toThrowError(expect.objectContaining({ code: 'INTENT_MISMATCH' }));
    state = reduceTransactionOrchestration(state, {
      type: 'send_result',
      signedTransactionDigest: SIGNED_DIGEST,
      signature: SIGNATURE,
      outcome: 'accepted',
    });
    state = reduceTransactionOrchestration(state, {
      type: 'block_height_observed',
      blockHeight: 111,
    });
    expect(state.phase).toBe('confirming');
    state = reduceTransactionOrchestration(state, {
      type: 'confirmation_observed',
      signature: SIGNATURE,
      blockHeight: 111,
      status: 'not_found',
    });
    expect(getTransactionOrchestrationAction(state)).toEqual({
      kind: 'rebuild_and_review',
      generation: 1,
    });
    state = rebuildTransactionOrchestration(state, {
      unsignedTransactionDigest: FRESH_DIGEST,
      recentBlockhash: FRESH_BLOCKHASH,
      lastValidBlockHeight: 150,
    });
    expect(state).toMatchObject({
      generation: 1,
      phase: 'awaiting_simulation',
      unsignedTransactionDigest: FRESH_DIGEST,
      signature: null,
      signedTransactionDigest: null,
    });
  });

  it('applies bounded retry policies and never signs after blockhash expiry', () => {
    let simulation = initial({ maxSimulationAttempts: 2 });
    simulation = reduceTransactionOrchestration(simulation, {
      type: 'simulation_failed',
      unsignedTransactionDigest: UNSIGNED_DIGEST,
      code: 'RPC_ERROR',
      retryable: true,
    });
    expect(simulation.phase).toBe('awaiting_simulation');
    simulation = reduceTransactionOrchestration(simulation, {
      type: 'simulation_failed',
      unsignedTransactionDigest: UNSIGNED_DIGEST,
      code: 'RPC_ERROR',
      retryable: true,
    });
    expect(getTransactionOrchestrationAction(simulation)).toEqual({
      kind: 'stop',
      failure: { code: 'RETRY_LIMIT_EXCEEDED', retryable: true },
    });

    let expired = initial();
    expired = reduceTransactionOrchestration(expired, {
      type: 'block_height_observed',
      blockHeight: 111,
    });
    expect(expired.phase).toBe('needs_rebuild');
    expect(() =>
      reduceTransactionOrchestration(expired, {
        type: 'simulation_succeeded',
        unsignedTransactionDigest: UNSIGNED_DIGEST,
        unitsConsumed: null,
      }),
    ).toThrowError(expect.objectContaining({ code: 'INTENT_MISMATCH' }));

    let sending = signedState();
    sending = reduceTransactionOrchestration(sending, {
      type: 'send_result',
      signedTransactionDigest: SIGNED_DIGEST,
      signature: SIGNATURE,
      outcome: 'rejected',
      code: 'RPC_ERROR',
      retryable: true,
    });
    expect(sending.phase).toBe('awaiting_send');
    expect(sending.sendAttempts).toBe(1);
  });

  it('round-trips JSON state, rejects tampering, and hashes exact bytes', async () => {
    const state = signedState();
    expect(parseTransactionOrchestrationState(JSON.parse(JSON.stringify(state)))).toEqual(state);
    expect(() =>
      parseTransactionOrchestrationState({ ...state, signedTransactionDigest: 'AA'.repeat(32) }),
    ).toThrowError(expect.objectContaining({ code: 'INTENT_MISMATCH' }));
    expect(() =>
      parseTransactionOrchestrationState({
        ...initial(),
        phase: 'awaiting_signature',
        simulationAttempts: 0,
      }),
    ).toThrowError(expect.objectContaining({ code: 'INTENT_MISMATCH' }));
    expect(() =>
      parseTransactionOrchestrationState({ ...state, simulationAttempts: 0 }),
    ).toThrowError(expect.objectContaining({ code: 'INTENT_MISMATCH' }));
    expect(() =>
      parseTransactionOrchestrationState({
        ...state,
        phase: 'confirming',
        sendAttempts: 0,
        confirmationStatus: 'not_found',
      }),
    ).toThrowError(expect.objectContaining({ code: 'INTENT_MISMATCH' }));
    expect(() =>
      parseTransactionOrchestrationState({
        ...initial(),
        signedTransactionDigest: SIGNED_DIGEST,
        signature: SIGNATURE,
      }),
    ).toThrowError(expect.objectContaining({ code: 'INTENT_MISMATCH' }));
    expect(() =>
      parseTransactionOrchestrationState({
        ...initial(),
        phase: 'failed',
        failure: { code: 'MADE_UP_ERROR', retryable: false },
      }),
    ).toThrowError(expect.objectContaining({ code: 'INTENT_MISMATCH' }));
    expect(await digestTransactionBytes(Uint8Array.of(1, 2, 3))).toBe(
      '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81',
    );
  });
});
