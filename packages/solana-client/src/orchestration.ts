import { bytesToHex, decodeBase58Bytes, sha256 } from '@desk/domain';

import {
  SOLANA_CLIENT_ERROR_CODES,
  SolanaClientError,
  type SolanaClientErrorCode,
} from './errors.js';
import { toPublicKey } from './pda.js';

export const TRANSACTION_ORCHESTRATION_STATE_VERSION = 1 as const;

export type TransactionOperationKind = 'create' | 'accept' | 'cancel' | 'alt';

export type TransactionOrchestrationFailure = Readonly<{
  code: SolanaClientErrorCode | 'RETRY_LIMIT_EXCEEDED';
  retryable: boolean;
}>;

/** Entirely JSON-safe. Persist after every transition and treat it as untrusted on reload. */
export type TransactionOrchestrationState = Readonly<{
  version: typeof TRANSACTION_ORCHESTRATION_STATE_VERSION;
  operationId: string;
  operation: TransactionOperationKind;
  generation: number;
  unsignedTransactionDigest: string;
  recentBlockhash: string;
  lastValidBlockHeight: string;
  currentBlockHeight: string | null;
  phase:
    | 'awaiting_simulation'
    | 'awaiting_signature'
    | 'awaiting_send'
    | 'confirming'
    | 'finalized'
    | 'needs_rebuild'
    | 'failed';
  simulationAttempts: number;
  sendAttempts: number;
  maxSimulationAttempts: number;
  maxSameBytesSendAttempts: number;
  unitsConsumed: number | null;
  signedTransactionDigest: string | null;
  signature: string | null;
  confirmationStatus: 'not_found' | 'processed' | 'confirmed' | 'finalized' | null;
  failure: TransactionOrchestrationFailure | null;
}>;

export type TransactionOrchestrationEvent =
  | Readonly<{ type: 'block_height_observed'; blockHeight: bigint | number | string }>
  | Readonly<{
      type: 'simulation_succeeded';
      unsignedTransactionDigest: string;
      unitsConsumed: number | null;
    }>
  | Readonly<{
      type: 'simulation_failed';
      unsignedTransactionDigest: string;
      code: SolanaClientErrorCode;
      retryable: boolean;
    }>
  | Readonly<{
      type: 'wallet_signed';
      unsignedTransactionDigest: string;
      recentBlockhash: string;
      signedTransactionDigest: string;
      signature: string;
    }>
  | Readonly<{
      type: 'send_result';
      signedTransactionDigest: string;
      signature: string;
      outcome: 'accepted' | 'ambiguous' | 'rejected';
      code?: SolanaClientErrorCode;
      retryable?: boolean;
    }>
  | Readonly<{
      type: 'confirmation_observed';
      signature: string;
      blockHeight: bigint | number | string;
      status: 'not_found' | 'processed' | 'confirmed' | 'finalized' | 'failed';
      code?: SolanaClientErrorCode;
    }>;

export type TransactionOrchestrationAction =
  | Readonly<{
      kind: 'simulate_exact_unsigned_transaction';
      unsignedTransactionDigest: string;
    }>
  | Readonly<{
      kind: 'request_wallet_signature';
      unsignedTransactionDigest: string;
      recentBlockhash: string;
    }>
  | Readonly<{
      kind: 'send_exact_signed_transaction';
      signedTransactionDigest: string;
      signature: string;
      attempt: number;
    }>
  | Readonly<{ kind: 'poll_finalized_signature'; signature: string }>
  | Readonly<{ kind: 'rebuild_and_review'; generation: number }>
  | Readonly<{ kind: 'complete'; signature: string }>
  | Readonly<{ kind: 'stop'; failure: TransactionOrchestrationFailure }>;

type JsonObject = Record<string, unknown>;

const ORCHESTRATION_FAILURE_CODES = new Set<string>([
  ...SOLANA_CLIENT_ERROR_CODES,
  'RETRY_LIMIT_EXCEEDED',
]);

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalU64(value: bigint | number | string, field: string): string {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new SolanaClientError('INTENT_MISMATCH', `${field} is invalid.`);
    }
    return String(value);
  }
  if (
    (typeof value !== 'bigint' &&
      (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(value))) ||
    (typeof value === 'bigint' && value < 0n)
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', `${field} is invalid.`);
  }
  const parsed = typeof value === 'bigint' ? value : BigInt(value);
  if (parsed > 0xffff_ffff_ffff_ffffn) {
    throw new SolanaClientError('INTENT_MISMATCH', `${field} exceeds u64.`);
  }
  return parsed.toString();
}

function assertDigest(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new SolanaClientError('INTENT_MISMATCH', `${field} must be a lowercase SHA-256 hex.`);
  }
}

function assertSignature(value: unknown): asserts value is string {
  if (typeof value !== 'string') {
    throw new SolanaClientError('INVALID_SIGNATURE', 'Transaction signature is invalid.');
  }
  try {
    decodeBase58Bytes(value, 64);
  } catch (cause) {
    throw new SolanaClientError('INVALID_SIGNATURE', 'Transaction signature is invalid.', cause);
  }
}

function assertOperationId(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 128 ||
    !/^[A-Za-z0-9._:-]+$/.test(value)
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Transaction operation id is invalid.');
  }
}

function positiveBoundedInteger(value: unknown, field: string, maximum = 100): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new SolanaClientError('INTENT_MISMATCH', `${field} is invalid.`);
  }
  return value as number;
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new SolanaClientError('INTENT_MISMATCH', `${field} is invalid.`);
  }
  return value as number;
}

function failure(value: unknown): TransactionOrchestrationFailure | null {
  if (value === null) return null;
  if (
    !isObject(value) ||
    typeof value.code !== 'string' ||
    !ORCHESTRATION_FAILURE_CODES.has(value.code) ||
    typeof value.retryable !== 'boolean'
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Transaction failure state is invalid.');
  }
  return {
    code: value.code as TransactionOrchestrationFailure['code'],
    retryable: value.retryable,
  };
}

export async function digestTransactionBytes(bytes: Uint8Array): Promise<string> {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new SolanaClientError('MALFORMED_TRANSACTION', 'Transaction bytes are empty.');
  }
  return bytesToHex(await sha256(bytes));
}

export function createTransactionOrchestrationState(input: {
  operationId: string;
  operation: TransactionOperationKind;
  unsignedTransactionDigest: string;
  recentBlockhash: string;
  lastValidBlockHeight: bigint | number | string;
  maxSimulationAttempts?: number;
  maxSameBytesSendAttempts?: number;
}): TransactionOrchestrationState {
  assertOperationId(input.operationId);
  if (!(['create', 'accept', 'cancel', 'alt'] as const).includes(input.operation)) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Transaction operation kind is invalid.');
  }
  assertDigest(input.unsignedTransactionDigest, 'unsignedTransactionDigest');
  toPublicKey(input.recentBlockhash, 'recentBlockhash');
  return {
    version: TRANSACTION_ORCHESTRATION_STATE_VERSION,
    operationId: input.operationId,
    operation: input.operation,
    generation: 0,
    unsignedTransactionDigest: input.unsignedTransactionDigest,
    recentBlockhash: input.recentBlockhash,
    lastValidBlockHeight: canonicalU64(input.lastValidBlockHeight, 'lastValidBlockHeight'),
    currentBlockHeight: null,
    phase: 'awaiting_simulation',
    simulationAttempts: 0,
    sendAttempts: 0,
    maxSimulationAttempts: positiveBoundedInteger(
      input.maxSimulationAttempts ?? 3,
      'maxSimulationAttempts',
    ),
    maxSameBytesSendAttempts: positiveBoundedInteger(
      input.maxSameBytesSendAttempts ?? 3,
      'maxSameBytesSendAttempts',
    ),
    unitsConsumed: null,
    signedTransactionDigest: null,
    signature: null,
    confirmationStatus: null,
    failure: null,
  };
}

/** Strictly parses persisted orchestration state before resuming any side effect. */
export function parseTransactionOrchestrationState(value: unknown): TransactionOrchestrationState {
  if (!isObject(value) || value.version !== TRANSACTION_ORCHESTRATION_STATE_VERSION) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Transaction orchestration version is invalid.');
  }
  assertOperationId(value.operationId);
  if (
    value.operation !== 'create' &&
    value.operation !== 'accept' &&
    value.operation !== 'cancel' &&
    value.operation !== 'alt'
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Transaction operation kind is invalid.');
  }
  assertDigest(value.unsignedTransactionDigest, 'unsignedTransactionDigest');
  if (typeof value.recentBlockhash !== 'string') {
    throw new SolanaClientError('INTENT_MISMATCH', 'Transaction blockhash is invalid.');
  }
  toPublicKey(value.recentBlockhash, 'recentBlockhash');
  const phases = new Set<TransactionOrchestrationState['phase']>([
    'awaiting_simulation',
    'awaiting_signature',
    'awaiting_send',
    'confirming',
    'finalized',
    'needs_rebuild',
    'failed',
  ]);
  if (typeof value.phase !== 'string' || !phases.has(value.phase as never)) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Transaction orchestration phase is invalid.');
  }
  const signedTransactionDigest = value.signedTransactionDigest;
  if (signedTransactionDigest !== null) {
    assertDigest(signedTransactionDigest, 'signedTransactionDigest');
  }
  const signature = value.signature;
  if (signature !== null) assertSignature(signature);
  const confirmationStatuses = new Set(['not_found', 'processed', 'confirmed', 'finalized']);
  if (
    value.confirmationStatus !== null &&
    (typeof value.confirmationStatus !== 'string' ||
      !confirmationStatuses.has(value.confirmationStatus))
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Transaction confirmation status is invalid.');
  }
  const unitsConsumed =
    value.unitsConsumed === null ? null : nonNegativeInteger(value.unitsConsumed, 'unitsConsumed');
  const parsed: TransactionOrchestrationState = {
    version: TRANSACTION_ORCHESTRATION_STATE_VERSION,
    operationId: value.operationId,
    operation: value.operation,
    generation: nonNegativeInteger(value.generation, 'generation'),
    unsignedTransactionDigest: value.unsignedTransactionDigest,
    recentBlockhash: value.recentBlockhash,
    lastValidBlockHeight: canonicalU64(
      value.lastValidBlockHeight as string,
      'lastValidBlockHeight',
    ),
    currentBlockHeight:
      value.currentBlockHeight === null
        ? null
        : canonicalU64(value.currentBlockHeight as string, 'currentBlockHeight'),
    phase: value.phase as TransactionOrchestrationState['phase'],
    simulationAttempts: nonNegativeInteger(value.simulationAttempts, 'simulationAttempts'),
    sendAttempts: nonNegativeInteger(value.sendAttempts, 'sendAttempts'),
    maxSimulationAttempts: positiveBoundedInteger(
      value.maxSimulationAttempts,
      'maxSimulationAttempts',
    ),
    maxSameBytesSendAttempts: positiveBoundedInteger(
      value.maxSameBytesSendAttempts,
      'maxSameBytesSendAttempts',
    ),
    unitsConsumed,
    signedTransactionDigest,
    signature,
    confirmationStatus:
      value.confirmationStatus as TransactionOrchestrationState['confirmationStatus'],
    failure: failure(value.failure),
  };
  if (
    parsed.simulationAttempts > parsed.maxSimulationAttempts ||
    parsed.sendAttempts > parsed.maxSameBytesSendAttempts ||
    (parsed.phase === 'awaiting_simulation' &&
      (parsed.simulationAttempts >= parsed.maxSimulationAttempts ||
        parsed.sendAttempts !== 0 ||
        parsed.unitsConsumed !== null ||
        parsed.signedTransactionDigest !== null ||
        parsed.signature !== null ||
        parsed.confirmationStatus !== null)) ||
    (parsed.phase === 'awaiting_signature' &&
      (parsed.simulationAttempts < 1 ||
        parsed.sendAttempts !== 0 ||
        parsed.signedTransactionDigest !== null ||
        parsed.signature !== null ||
        parsed.confirmationStatus !== null ||
        parsed.failure !== null)) ||
    ((parsed.phase === 'awaiting_send' ||
      parsed.phase === 'confirming' ||
      parsed.phase === 'finalized') &&
      (parsed.simulationAttempts < 1 ||
        parsed.signature === null ||
        parsed.signedTransactionDigest === null)) ||
    (parsed.phase === 'awaiting_send' && parsed.sendAttempts >= parsed.maxSameBytesSendAttempts) ||
    ((parsed.phase === 'confirming' || parsed.phase === 'finalized') && parsed.sendAttempts < 1) ||
    (parsed.phase === 'confirming' &&
      (parsed.confirmationStatus === null || parsed.failure !== null)) ||
    (parsed.phase === 'finalized' &&
      (parsed.confirmationStatus !== 'finalized' || parsed.failure !== null)) ||
    (parsed.phase === 'needs_rebuild' && (parsed.failure === null || !parsed.failure.retryable)) ||
    (parsed.phase === 'failed' && parsed.failure === null)
  ) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Persisted transaction orchestration invariants are invalid.',
    );
  }
  return parsed;
}

function isExpired(state: TransactionOrchestrationState, blockHeight: string): boolean {
  return BigInt(blockHeight) > BigInt(state.lastValidBlockHeight);
}

function assertPhase(
  state: TransactionOrchestrationState,
  expected: TransactionOrchestrationState['phase'],
  event: TransactionOrchestrationEvent['type'],
): void {
  if (state.phase !== expected) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      `${event} is not allowed while transaction phase is ${state.phase}.`,
    );
  }
}

function assertUnsignedIdentity(state: TransactionOrchestrationState, digest: string): void {
  assertDigest(digest, 'unsignedTransactionDigest');
  if (digest !== state.unsignedTransactionDigest) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Transaction event refers to different unsigned bytes.',
    );
  }
}

function assertSignedIdentity(
  state: TransactionOrchestrationState,
  digest: string,
  signature: string,
): void {
  assertDigest(digest, 'signedTransactionDigest');
  assertSignature(signature);
  if (digest !== state.signedTransactionDigest || signature !== state.signature) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Transaction event refers to different signed bytes or signature.',
    );
  }
}

export function reduceTransactionOrchestration(
  current: TransactionOrchestrationState,
  event: TransactionOrchestrationEvent,
): TransactionOrchestrationState {
  const state = parseTransactionOrchestrationState(current);
  if (state.phase === 'finalized' || state.phase === 'failed' || state.phase === 'needs_rebuild') {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      `Transaction phase ${state.phase} does not accept more events.`,
    );
  }

  if (event.type === 'block_height_observed') {
    const blockHeight = canonicalU64(event.blockHeight, 'blockHeight');
    if (
      state.currentBlockHeight !== null &&
      BigInt(blockHeight) < BigInt(state.currentBlockHeight)
    ) {
      throw new SolanaClientError('RPC_ERROR', 'Observed block height moved backwards.');
    }
    if (isExpired(state, blockHeight) && state.phase !== 'confirming') {
      return {
        ...state,
        currentBlockHeight: blockHeight,
        phase: 'needs_rebuild',
        failure: { code: 'BLOCKHASH_EXPIRED', retryable: true },
      };
    }
    return { ...state, currentBlockHeight: blockHeight };
  }

  if (event.type === 'simulation_succeeded') {
    assertPhase(state, 'awaiting_simulation', event.type);
    assertUnsignedIdentity(state, event.unsignedTransactionDigest);
    if (
      event.unitsConsumed !== null &&
      (!Number.isSafeInteger(event.unitsConsumed) || event.unitsConsumed < 0)
    ) {
      throw new SolanaClientError('SIMULATION_FAILED', 'Simulation units are invalid.');
    }
    return {
      ...state,
      phase: 'awaiting_signature',
      simulationAttempts: state.simulationAttempts + 1,
      unitsConsumed: event.unitsConsumed,
      failure: null,
    };
  }

  if (event.type === 'simulation_failed') {
    assertPhase(state, 'awaiting_simulation', event.type);
    assertUnsignedIdentity(state, event.unsignedTransactionDigest);
    const attempts = state.simulationAttempts + 1;
    const exhausted = attempts >= state.maxSimulationAttempts;
    return {
      ...state,
      simulationAttempts: attempts,
      phase: event.retryable && !exhausted ? 'awaiting_simulation' : 'failed',
      failure: {
        code: exhausted && event.retryable ? 'RETRY_LIMIT_EXCEEDED' : event.code,
        retryable: event.retryable,
      },
    };
  }

  if (event.type === 'wallet_signed') {
    assertPhase(state, 'awaiting_signature', event.type);
    assertUnsignedIdentity(state, event.unsignedTransactionDigest);
    if (event.recentBlockhash !== state.recentBlockhash) {
      throw new SolanaClientError('INTENT_MISMATCH', 'Wallet-signed blockhash changed.');
    }
    assertDigest(event.signedTransactionDigest, 'signedTransactionDigest');
    assertSignature(event.signature);
    return {
      ...state,
      phase: 'awaiting_send',
      signedTransactionDigest: event.signedTransactionDigest,
      signature: event.signature,
      failure: null,
    };
  }

  if (event.type === 'send_result') {
    assertPhase(state, 'awaiting_send', event.type);
    assertSignedIdentity(state, event.signedTransactionDigest, event.signature);
    const attempts = state.sendAttempts + 1;
    if (event.outcome === 'accepted' || event.outcome === 'ambiguous') {
      return {
        ...state,
        phase: 'confirming',
        sendAttempts: attempts,
        confirmationStatus: 'not_found',
        failure: null,
      };
    }
    if (event.code === undefined || event.retryable === undefined) {
      throw new SolanaClientError(
        'INTENT_MISMATCH',
        'Rejected send result requires an error code and retry policy.',
      );
    }
    if (event.code === 'BLOCKHASH_EXPIRED') {
      return {
        ...state,
        phase: 'needs_rebuild',
        sendAttempts: attempts,
        failure: { code: event.code, retryable: true },
      };
    }
    const exhausted = attempts >= state.maxSameBytesSendAttempts;
    return {
      ...state,
      phase: event.retryable && !exhausted ? 'awaiting_send' : 'failed',
      sendAttempts: attempts,
      failure: {
        code: exhausted && event.retryable ? 'RETRY_LIMIT_EXCEEDED' : event.code,
        retryable: event.retryable,
      },
    };
  }

  assertPhase(state, 'confirming', event.type);
  assertSignature(event.signature);
  if (event.signature !== state.signature) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Confirmation signature changed.');
  }
  const blockHeight = canonicalU64(event.blockHeight, 'blockHeight');
  if (state.currentBlockHeight !== null && BigInt(blockHeight) < BigInt(state.currentBlockHeight)) {
    throw new SolanaClientError('RPC_ERROR', 'Observed block height moved backwards.');
  }
  if (event.status === 'failed') {
    if (event.code === undefined) {
      throw new SolanaClientError('INTENT_MISMATCH', 'Failed confirmation requires an error code.');
    }
    return {
      ...state,
      currentBlockHeight: blockHeight,
      phase: 'failed',
      failure: { code: event.code, retryable: false },
    };
  }
  if (event.status === 'finalized') {
    return {
      ...state,
      currentBlockHeight: blockHeight,
      phase: 'finalized',
      confirmationStatus: 'finalized',
      failure: null,
    };
  }
  if (event.status === 'not_found' && isExpired(state, blockHeight)) {
    return {
      ...state,
      currentBlockHeight: blockHeight,
      phase: 'needs_rebuild',
      confirmationStatus: 'not_found',
      failure: { code: 'BLOCKHASH_EXPIRED', retryable: true },
    };
  }
  if (event.status === 'not_found' && state.sendAttempts < state.maxSameBytesSendAttempts) {
    return {
      ...state,
      currentBlockHeight: blockHeight,
      phase: 'awaiting_send',
      confirmationStatus: 'not_found',
      failure: null,
    };
  }
  return {
    ...state,
    currentBlockHeight: blockHeight,
    confirmationStatus: event.status,
    failure: null,
  };
}

export function getTransactionOrchestrationAction(
  current: TransactionOrchestrationState,
): TransactionOrchestrationAction {
  const state = parseTransactionOrchestrationState(current);
  switch (state.phase) {
    case 'awaiting_simulation':
      return {
        kind: 'simulate_exact_unsigned_transaction',
        unsignedTransactionDigest: state.unsignedTransactionDigest,
      };
    case 'awaiting_signature':
      return {
        kind: 'request_wallet_signature',
        unsignedTransactionDigest: state.unsignedTransactionDigest,
        recentBlockhash: state.recentBlockhash,
      };
    case 'awaiting_send':
      return {
        kind: 'send_exact_signed_transaction',
        signedTransactionDigest: state.signedTransactionDigest!,
        signature: state.signature!,
        attempt: state.sendAttempts + 1,
      };
    case 'confirming':
      return { kind: 'poll_finalized_signature', signature: state.signature! };
    case 'needs_rebuild':
      return { kind: 'rebuild_and_review', generation: state.generation + 1 };
    case 'finalized':
      return { kind: 'complete', signature: state.signature! };
    case 'failed':
      return { kind: 'stop', failure: state.failure! };
  }
}

/** Fresh bytes require a fresh simulation and user review; signed state is never carried over. */
export function rebuildTransactionOrchestration(
  current: TransactionOrchestrationState,
  input: {
    unsignedTransactionDigest: string;
    recentBlockhash: string;
    lastValidBlockHeight: bigint | number | string;
  },
): TransactionOrchestrationState {
  const state = parseTransactionOrchestrationState(current);
  if (state.phase !== 'needs_rebuild' && !(state.phase === 'failed' && state.failure?.retryable)) {
    throw new SolanaClientError(
      'INTENT_MISMATCH',
      'Only an expired or retryable failed transaction may be rebuilt.',
    );
  }
  assertDigest(input.unsignedTransactionDigest, 'unsignedTransactionDigest');
  toPublicKey(input.recentBlockhash, 'recentBlockhash');
  return {
    ...state,
    generation: state.generation + 1,
    unsignedTransactionDigest: input.unsignedTransactionDigest,
    recentBlockhash: input.recentBlockhash,
    lastValidBlockHeight: canonicalU64(input.lastValidBlockHeight, 'lastValidBlockHeight'),
    currentBlockHeight: null,
    phase: 'awaiting_simulation',
    simulationAttempts: 0,
    sendAttempts: 0,
    unitsConsumed: null,
    signedTransactionDigest: null,
    signature: null,
    confirmationStatus: null,
    failure: null,
  };
}
