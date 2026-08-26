import {
  base64ToBytes,
  decodeBase58Bytes,
  decodeCanonicalOffer,
  hashCanonicalOffer,
} from '@desk/domain';
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  type PublicKey,
  type PublicKeyInitData,
  type TransactionInstruction,
} from '@solana/web3.js';

import { SolanaClientError } from './errors.js';
import { AllowlistKind, CLASSIC_TOKEN_PROGRAM_ID } from './constants.js';
import { decodeFillOfferInstructionData, type AllowlistSelection } from './instructions.js';
import {
  deriveAllowlistEntryPda,
  deriveCancelReceiptPda,
  deriveFillReceiptPda,
  deriveMakerStatePda,
  deriveMetadataPda,
  deriveProtocolConfigPda,
  deriveSettlementAuthorityPda,
  toPublicKey,
} from './pda.js';
import { deriveAssociatedTokenAddress } from './token.js';
import {
  assertAddressLookupTableSnapshot,
  type AddressLookupTableSnapshot,
  type ReviewedAddressLookupTable,
} from './v0.js';

export const ADDRESS_LOOKUP_TABLE_MAX_ADDRESSES = 256;
export const ADDRESS_LOOKUP_TABLE_EXTEND_CHUNK_SIZE = 20;

const U64_MAX = 0xffff_ffff_ffff_ffffn;

export type AddressLookupTableLifecycleStep = Readonly<{
  kind: 'create' | 'extend' | 'freeze';
  instructions: readonly TransactionInstruction[];
  expectedAddressCount: number;
}>;

export type FrozenAddressLookupTableLifecyclePlan = Readonly<{
  tableAddress: PublicKey;
  authority: PublicKey;
  payer: PublicKey;
  recentSlot: bigint;
  addresses: readonly PublicKey[];
  snapshot: AddressLookupTableSnapshot;
  steps: readonly AddressLookupTableLifecycleStep[];
}>;

export const ADDRESS_LOOKUP_TABLE_LIFECYCLE_STATE_VERSION = 1 as const;

/** JSON-safe source of truth. Instructions are deterministically rebuilt after loading. */
export type SerializedFrozenAddressLookupTableLifecyclePlan = Readonly<{
  version: typeof ADDRESS_LOOKUP_TABLE_LIFECYCLE_STATE_VERSION;
  tableAddress: string;
  authority: string;
  payer: string;
  recentSlot: string;
  addresses: readonly string[];
}>;

export type AddressLookupTableLifecycleSubmission = Readonly<{
  stepIndex: number;
  signature: string;
  submittedAtSlot: number;
}>;

export type AddressLookupTableLifecycleState = Readonly<{
  version: typeof ADDRESS_LOOKUP_TABLE_LIFECYCLE_STATE_VERSION;
  plan: SerializedFrozenAddressLookupTableLifecyclePlan;
  lastObservedSlot: number | null;
  observedAddressCount: number | null;
  observedFrozen: boolean;
  status:
    | 'reconciling'
    | 'create_required'
    | 'extend_required'
    | 'freeze_required'
    | 'waiting_for_finalization'
    | 'waiting_for_activation'
    | 'ready';
  inFlight: AddressLookupTableLifecycleSubmission | null;
}>;

export type AddressLookupTableLifecycleObservation =
  | Readonly<{ kind: 'missing'; observedSlot: number }>
  | Readonly<{
      kind: 'present';
      observedSlot: number;
      tableAddress: string;
      addresses: readonly string[];
      authority: string | null;
      active: boolean;
      lastExtendedSlot: number;
      lastExtendedSlotStartIndex: number;
    }>;

export type AddressLookupTableLifecycleAction =
  | Readonly<{
      kind: 'submit_step';
      stepIndex: number;
      step: AddressLookupTableLifecycleStep;
    }>
  | Readonly<{
      kind: 'wait_for_finalization';
      stepIndex: number;
      signature: string;
    }>
  | Readonly<{
      kind: 'wait_for_activation';
      lastExtendedSlot: number;
      observedSlot: number;
    }>
  | Readonly<{ kind: 'ready'; snapshot: AddressLookupTableSnapshot }>;

export type AddressLookupTableLifecycleReconciliation = Readonly<{
  state: AddressLookupTableLifecycleState;
  action: AddressLookupTableLifecycleAction;
}>;

function parseSlot(value: bigint | number, field: string): bigint {
  if (
    (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0)) ||
    (typeof value === 'bigint' && (value < 0n || value > U64_MAX))
  ) {
    throw new SolanaClientError('ADDRESS_LOOKUP_MISMATCH', `${field} is not a valid u64 slot.`);
  }
  return BigInt(value);
}

function exactUniqueAddresses(values: readonly PublicKeyInitData[], field: string): PublicKey[] {
  if (values.length === 0 || values.length > ADDRESS_LOOKUP_TABLE_MAX_ADDRESSES) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      `${field} must contain 1..${ADDRESS_LOOKUP_TABLE_MAX_ADDRESSES} addresses.`,
    );
  }
  const addresses = values.map((value, index) => toPublicKey(value, `${field} ${index}`));
  const seen = new Set<string>();
  for (const address of addresses) {
    const encoded = address.toBase58();
    if (seen.has(encoded)) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        `${field} contains a duplicate address.`,
      );
    }
    seen.add(encoded);
  }
  return addresses;
}

/**
 * Produces deterministic, separately signable create/extend/freeze steps.
 * Freeze is deliberately a final step: callers must finalize every extension
 * and observe the table in a later slot before submitting it.
 */
export function planFrozenAddressLookupTableLifecycle(input: {
  authority: PublicKeyInitData;
  payer: PublicKeyInitData;
  recentSlot: bigint | number;
  makerKnownAddresses: readonly PublicKeyInitData[];
}): FrozenAddressLookupTableLifecyclePlan {
  const authority = toPublicKey(input.authority, 'lookup table authority');
  const payer = toPublicKey(input.payer, 'lookup table payer');
  const recentSlot = parseSlot(input.recentSlot, 'recentSlot');
  const addresses = exactUniqueAddresses(input.makerKnownAddresses, 'maker-known addresses');
  const [createInstruction, tableAddress] = AddressLookupTableProgram.createLookupTable({
    authority,
    payer,
    recentSlot,
  });

  const steps: AddressLookupTableLifecycleStep[] = [
    { kind: 'create', instructions: [createInstruction], expectedAddressCount: 0 },
  ];
  for (
    let offset = 0;
    offset < addresses.length;
    offset += ADDRESS_LOOKUP_TABLE_EXTEND_CHUNK_SIZE
  ) {
    const chunk = addresses.slice(offset, offset + ADDRESS_LOOKUP_TABLE_EXTEND_CHUNK_SIZE);
    steps.push({
      kind: 'extend',
      instructions: [
        AddressLookupTableProgram.extendLookupTable({
          authority,
          payer,
          lookupTable: tableAddress,
          addresses: chunk,
        }),
      ],
      expectedAddressCount: offset + chunk.length,
    });
  }
  steps.push({
    kind: 'freeze',
    instructions: [
      AddressLookupTableProgram.freezeLookupTable({ authority, lookupTable: tableAddress }),
    ],
    expectedAddressCount: addresses.length,
  });

  return {
    tableAddress,
    authority,
    payer,
    recentSlot,
    addresses,
    snapshot: { address: tableAddress, addresses },
    steps,
  };
}

export function serializeFrozenAddressLookupTableLifecyclePlan(
  plan: FrozenAddressLookupTableLifecyclePlan,
): SerializedFrozenAddressLookupTableLifecyclePlan {
  return {
    version: ADDRESS_LOOKUP_TABLE_LIFECYCLE_STATE_VERSION,
    tableAddress: plan.tableAddress.toBase58(),
    authority: plan.authority.toBase58(),
    payer: plan.payer.toBase58(),
    recentSlot: plan.recentSlot.toString(),
    addresses: plan.addresses.map((address) => address.toBase58()),
  };
}

function parseSerializedLifecyclePlan(
  value: unknown,
): SerializedFrozenAddressLookupTableLifecyclePlan {
  if (!isObject(value) || value.version !== ADDRESS_LOOKUP_TABLE_LIFECYCLE_STATE_VERSION) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Persisted lookup-table lifecycle plan version is invalid.',
    );
  }
  const { tableAddress, authority, payer, recentSlot, addresses } = value;
  if (
    typeof tableAddress !== 'string' ||
    typeof authority !== 'string' ||
    typeof payer !== 'string' ||
    typeof recentSlot !== 'string' ||
    !/^(?:0|[1-9][0-9]*)$/.test(recentSlot) ||
    !Array.isArray(addresses) ||
    !addresses.every((address) => typeof address === 'string')
  ) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Persisted lookup-table lifecycle plan is malformed.',
    );
  }
  return {
    version: ADDRESS_LOOKUP_TABLE_LIFECYCLE_STATE_VERSION,
    tableAddress,
    authority,
    payer,
    recentSlot,
    addresses: addresses as string[],
  };
}

/** Rebuilds every lifecycle instruction and rejects any tampered persisted field. */
export function deserializeFrozenAddressLookupTableLifecyclePlan(
  value: unknown,
): FrozenAddressLookupTableLifecyclePlan {
  const serialized = parseSerializedLifecyclePlan(value);
  const plan = planFrozenAddressLookupTableLifecycle({
    authority: serialized.authority,
    payer: serialized.payer,
    recentSlot: BigInt(serialized.recentSlot),
    makerKnownAddresses: serialized.addresses,
  });
  if (plan.tableAddress.toBase58() !== serialized.tableAddress) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Persisted lookup-table address does not match its deterministic lifecycle plan.',
    );
  }
  return plan;
}

export function createAddressLookupTableLifecycleState(
  plan: FrozenAddressLookupTableLifecyclePlan,
): AddressLookupTableLifecycleState {
  // Round-tripping here guarantees only a deterministic plan can be persisted.
  const serialized = serializeFrozenAddressLookupTableLifecyclePlan(plan);
  deserializeFrozenAddressLookupTableLifecyclePlan(serialized);
  return {
    version: ADDRESS_LOOKUP_TABLE_LIFECYCLE_STATE_VERSION,
    plan: serialized,
    lastObservedSlot: null,
    observedAddressCount: null,
    observedFrozen: false,
    status: 'reconciling',
    inFlight: null,
  };
}

function parseNonNegativeSafeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new SolanaClientError('ADDRESS_LOOKUP_MISMATCH', `${field} is invalid.`);
  }
  return value as number;
}

function assertTransactionSignature(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string') {
    throw new SolanaClientError('ADDRESS_LOOKUP_MISMATCH', `${field} is invalid.`);
  }
  try {
    decodeBase58Bytes(value, 64);
  } catch (cause) {
    throw new SolanaClientError('ADDRESS_LOOKUP_MISMATCH', `${field} is invalid.`, cause);
  }
}

/** Treat persisted lifecycle state as untrusted input on every process restart. */
export function parseAddressLookupTableLifecycleState(
  value: unknown,
): AddressLookupTableLifecycleState {
  if (!isObject(value) || value.version !== ADDRESS_LOOKUP_TABLE_LIFECYCLE_STATE_VERSION) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Persisted lookup-table lifecycle state version is invalid.',
    );
  }
  const plan = parseSerializedLifecyclePlan(value.plan);
  const runtimePlan = deserializeFrozenAddressLookupTableLifecyclePlan(plan);
  const validStatuses = new Set<AddressLookupTableLifecycleState['status']>([
    'reconciling',
    'create_required',
    'extend_required',
    'freeze_required',
    'waiting_for_finalization',
    'waiting_for_activation',
    'ready',
  ]);
  if (typeof value.status !== 'string' || !validStatuses.has(value.status as never)) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Persisted lookup-table lifecycle status is invalid.',
    );
  }
  const lastObservedSlot =
    value.lastObservedSlot === null
      ? null
      : parseNonNegativeSafeInteger(value.lastObservedSlot, 'lastObservedSlot');
  const observedAddressCount =
    value.observedAddressCount === null
      ? null
      : parseNonNegativeSafeInteger(value.observedAddressCount, 'observedAddressCount');
  if (observedAddressCount !== null && observedAddressCount > plan.addresses.length) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Persisted lookup-table address count exceeds the plan.',
    );
  }
  if (typeof value.observedFrozen !== 'boolean') {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Persisted lookup-table frozen flag is invalid.',
    );
  }
  let inFlight: AddressLookupTableLifecycleSubmission | null = null;
  if (value.inFlight !== null) {
    if (!isObject(value.inFlight) || typeof value.inFlight.signature !== 'string') {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        'Persisted lookup-table submission is invalid.',
      );
    }
    assertTransactionSignature(value.inFlight.signature, 'submission signature');
    const stepIndex = parseNonNegativeSafeInteger(value.inFlight.stepIndex, 'stepIndex');
    const submittedAtSlot = parseNonNegativeSafeInteger(
      value.inFlight.submittedAtSlot,
      'submittedAtSlot',
    );
    const stepCount = runtimePlan.steps.length;
    if (stepIndex >= stepCount) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        'Persisted lookup-table submission step is invalid.',
      );
    }
    inFlight = { stepIndex, signature: value.inFlight.signature, submittedAtSlot };
  }
  const status = value.status as AddressLookupTableLifecycleState['status'];
  const allowedCounts = new Set([
    0,
    ...runtimePlan.steps
      .filter((step) => step.kind === 'extend')
      .map((step) => step.expectedAddressCount),
  ]);
  const requiredStepIndex = (() => {
    if (value.observedFrozen === true) return -1;
    if (observedAddressCount === null) return 0;
    if (observedAddressCount === runtimePlan.addresses.length) {
      return runtimePlan.steps.length - 1;
    }
    return runtimePlan.steps.findIndex(
      (step) => step.kind === 'extend' && step.expectedAddressCount > observedAddressCount,
    );
  })();
  const consistent =
    (observedAddressCount === null || allowedCounts.has(observedAddressCount)) &&
    !(observedAddressCount !== null && lastObservedSlot === null) &&
    !(value.observedFrozen === true && observedAddressCount !== runtimePlan.addresses.length) &&
    (status !== 'create_required' ||
      (lastObservedSlot !== null &&
        observedAddressCount === null &&
        value.observedFrozen === false &&
        inFlight === null)) &&
    (status !== 'extend_required' ||
      (lastObservedSlot !== null &&
        observedAddressCount !== null &&
        observedAddressCount < runtimePlan.addresses.length &&
        runtimePlan.steps[requiredStepIndex]?.kind === 'extend' &&
        value.observedFrozen === false &&
        inFlight === null)) &&
    (status !== 'freeze_required' ||
      (lastObservedSlot !== null &&
        observedAddressCount === runtimePlan.addresses.length &&
        value.observedFrozen === false &&
        inFlight === null)) &&
    (status !== 'waiting_for_finalization' ||
      (lastObservedSlot !== null &&
        value.observedFrozen === false &&
        inFlight !== null &&
        inFlight.stepIndex === requiredStepIndex)) &&
    ((status !== 'waiting_for_activation' && status !== 'ready') ||
      (lastObservedSlot !== null &&
        observedAddressCount === runtimePlan.addresses.length &&
        value.observedFrozen === true &&
        inFlight === null)) &&
    (status !== 'reconciling' || inFlight === null) &&
    (status === 'waiting_for_finalization' || inFlight === null);
  if (!consistent) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Persisted lookup-table lifecycle progress is internally inconsistent.',
    );
  }
  return {
    version: ADDRESS_LOOKUP_TABLE_LIFECYCLE_STATE_VERSION,
    plan,
    lastObservedSlot,
    observedAddressCount,
    observedFrozen: value.observedFrozen,
    status,
    inFlight,
  };
}

export function recordAddressLookupTableLifecycleSubmission(
  current: AddressLookupTableLifecycleState,
  submission: AddressLookupTableLifecycleSubmission,
): AddressLookupTableLifecycleState {
  const state = parseAddressLookupTableLifecycleState(current);
  const plan = deserializeFrozenAddressLookupTableLifecyclePlan(state.plan);
  let requiredStepIndex: number;
  if (state.status === 'create_required') {
    requiredStepIndex = 0;
  } else if (state.status === 'extend_required') {
    const observed = state.observedAddressCount ?? 0;
    requiredStepIndex = plan.steps.findIndex(
      (step) => step.kind === 'extend' && step.expectedAddressCount > observed,
    );
  } else if (state.status === 'freeze_required') {
    requiredStepIndex = plan.steps.length - 1;
  } else {
    requiredStepIndex = -1;
  }
  assertTransactionSignature(submission.signature, 'submission signature');
  if (
    state.inFlight !== null ||
    !Number.isInteger(submission.stepIndex) ||
    submission.stepIndex < 0 ||
    submission.stepIndex >= plan.steps.length ||
    submission.stepIndex !== requiredStepIndex ||
    !Number.isSafeInteger(submission.submittedAtSlot) ||
    submission.submittedAtSlot < 0 ||
    (state.lastObservedSlot !== null && submission.submittedAtSlot < state.lastObservedSlot)
  ) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup-table lifecycle submission cannot be recorded.',
    );
  }
  return {
    ...state,
    status: 'waiting_for_finalization',
    inFlight: { ...submission },
  };
}

/** Clear only after a definitive failed/expired submission; ambiguous sends must be reconciled. */
export function clearAddressLookupTableLifecycleSubmission(
  current: AddressLookupTableLifecycleState,
  signature: string,
): AddressLookupTableLifecycleState {
  const state = parseAddressLookupTableLifecycleState(current);
  if (state.inFlight === null || state.inFlight.signature !== signature) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup-table lifecycle submission identity does not match.',
    );
  }
  return { ...state, status: 'reconciling', inFlight: null };
}

export function createAddressLookupTableLifecycleObservation(input: {
  account: AddressLookupTableAccount | null;
  observedSlot: number;
}): AddressLookupTableLifecycleObservation {
  const observedSlot = parseNonNegativeSafeInteger(input.observedSlot, 'observedSlot');
  if (input.account === null) return { kind: 'missing', observedSlot };
  return {
    kind: 'present',
    observedSlot,
    tableAddress: input.account.key.toBase58(),
    addresses: input.account.state.addresses.map((address) => address.toBase58()),
    authority: input.account.state.authority?.toBase58() ?? null,
    active: input.account.isActive(),
    lastExtendedSlot: parseNonNegativeSafeInteger(
      input.account.state.lastExtendedSlot,
      'lastExtendedSlot',
    ),
    lastExtendedSlotStartIndex: parseNonNegativeSafeInteger(
      input.account.state.lastExtendedSlotStartIndex,
      'lastExtendedSlotStartIndex',
    ),
  };
}

export function parseAddressLookupTableLifecycleObservation(
  value: unknown,
): AddressLookupTableLifecycleObservation {
  if (!isObject(value)) {
    throw new SolanaClientError('ADDRESS_LOOKUP_MISMATCH', 'ALT observation is malformed.');
  }
  const observedSlot = parseNonNegativeSafeInteger(value.observedSlot, 'observedSlot');
  if (value.kind === 'missing') return { kind: 'missing', observedSlot };
  if (
    value.kind !== 'present' ||
    typeof value.tableAddress !== 'string' ||
    !Array.isArray(value.addresses) ||
    !value.addresses.every((address) => typeof address === 'string') ||
    (value.authority !== null && typeof value.authority !== 'string') ||
    typeof value.active !== 'boolean'
  ) {
    throw new SolanaClientError('ADDRESS_LOOKUP_MISMATCH', 'ALT observation is malformed.');
  }
  const tableAddress = toPublicKey(value.tableAddress, 'observed lookup table').toBase58();
  const addresses = value.addresses.map((address, index) =>
    toPublicKey(address as string, `observed lookup address ${index}`).toBase58(),
  );
  if (
    addresses.length > ADDRESS_LOOKUP_TABLE_MAX_ADDRESSES ||
    new Set(addresses).size !== addresses.length
  ) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'ALT observation address list is invalid.',
    );
  }
  const authority =
    value.authority === null
      ? null
      : toPublicKey(value.authority as string, 'observed lookup authority').toBase58();
  return {
    kind: 'present',
    observedSlot,
    tableAddress,
    addresses,
    authority,
    active: value.active,
    lastExtendedSlot: parseNonNegativeSafeInteger(value.lastExtendedSlot, 'lastExtendedSlot'),
    lastExtendedSlotStartIndex: parseNonNegativeSafeInteger(
      value.lastExtendedSlotStartIndex,
      'lastExtendedSlotStartIndex',
    ),
  };
}

function completedLifecycleStepIndex(
  plan: FrozenAddressLookupTableLifecyclePlan,
  addressCount: number,
  frozen: boolean,
): number {
  if (frozen) return plan.steps.length - 1;
  if (addressCount === 0) return 0;
  let completed = 0;
  for (let index = 1; index < plan.steps.length - 1; index += 1) {
    if (plan.steps[index]!.expectedAddressCount <= addressCount) completed = index;
  }
  return completed;
}

/**
 * Reconciles finalized account state with a persisted plan. The observation is
 * authoritative; callers never advance progress merely because an RPC send returned.
 */
export function reconcileAddressLookupTableLifecycle(
  current: AddressLookupTableLifecycleState,
  observation: AddressLookupTableLifecycleObservation,
): AddressLookupTableLifecycleReconciliation {
  const state = parseAddressLookupTableLifecycleState(current);
  const plan = deserializeFrozenAddressLookupTableLifecyclePlan(state.plan);
  const observed = parseAddressLookupTableLifecycleObservation(observation);
  const observedSlot = observed.observedSlot;
  if (state.lastObservedSlot !== null && observedSlot < state.lastObservedSlot) {
    throw new SolanaClientError(
      'RPC_ERROR',
      'Lookup-table reconciliation observation moved backwards.',
    );
  }

  if (observed.kind === 'missing') {
    if (state.observedAddressCount !== null || state.observedFrozen) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        'A previously observed lookup table disappeared from finalized state.',
      );
    }
    const nextState: AddressLookupTableLifecycleState = {
      ...state,
      lastObservedSlot: observedSlot,
      status: state.inFlight === null ? 'create_required' : 'waiting_for_finalization',
    };
    return state.inFlight === null
      ? { state: nextState, action: { kind: 'submit_step', stepIndex: 0, step: plan.steps[0]! } }
      : {
          state: nextState,
          action: {
            kind: 'wait_for_finalization',
            stepIndex: state.inFlight.stepIndex,
            signature: state.inFlight.signature,
          },
        };
  }

  if (observed.tableAddress !== plan.tableAddress.toBase58() || !observed.active) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Observed lookup table address or activation state is invalid.',
    );
  }
  if (observed.addresses.length > plan.addresses.length) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Observed lookup table contains unreviewed addresses.',
    );
  }
  for (let index = 0; index < observed.addresses.length; index += 1) {
    if (observed.addresses[index] !== plan.addresses[index]!.toBase58()) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        `Observed lookup table differs from the plan at index ${index}.`,
      );
    }
  }
  const allowedCounts = new Set([
    0,
    ...plan.steps.filter((step) => step.kind === 'extend').map((step) => step.expectedAddressCount),
  ]);
  if (!allowedCounts.has(observed.addresses.length)) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Observed lookup table length is not an atomic lifecycle boundary.',
    );
  }
  const frozen = observed.authority === null;
  if (!frozen && observed.authority !== plan.authority.toBase58()) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Observed lookup table has an unexpected authority.',
    );
  }
  if (frozen && observed.addresses.length !== plan.addresses.length) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup table was frozen before all reviewed addresses were installed.',
    );
  }
  if (
    observed.addresses.length > 0 &&
    (observed.lastExtendedSlotStartIndex >= observed.addresses.length ||
      observed.lastExtendedSlotStartIndex < 0)
  ) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Observed lookup table extension metadata is invalid.',
    );
  }

  const completedStep = completedLifecycleStepIndex(plan, observed.addresses.length, frozen);
  if (state.inFlight !== null && completedStep < state.inFlight.stepIndex) {
    const nextState: AddressLookupTableLifecycleState = {
      ...state,
      lastObservedSlot: observedSlot,
      observedAddressCount: observed.addresses.length,
      observedFrozen: frozen,
      status: 'waiting_for_finalization',
    };
    return {
      state: nextState,
      action: {
        kind: 'wait_for_finalization',
        stepIndex: state.inFlight.stepIndex,
        signature: state.inFlight.signature,
      },
    };
  }
  const reconciledState: AddressLookupTableLifecycleState = {
    ...state,
    lastObservedSlot: observedSlot,
    observedAddressCount: observed.addresses.length,
    observedFrozen: frozen,
    status: 'reconciling',
    inFlight: null,
  };

  if (frozen) {
    if (observedSlot <= observed.lastExtendedSlot) {
      return {
        state: { ...reconciledState, status: 'waiting_for_activation' },
        action: {
          kind: 'wait_for_activation',
          lastExtendedSlot: observed.lastExtendedSlot,
          observedSlot,
        },
      };
    }
    return {
      state: { ...reconciledState, status: 'ready' },
      action: { kind: 'ready', snapshot: plan.snapshot },
    };
  }

  const nextStepIndex = completedStep + 1;
  const nextStep = plan.steps[nextStepIndex];
  if (nextStep === undefined) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup-table lifecycle progress exceeds its plan.',
    );
  }
  const status = nextStep.kind === 'extend' ? 'extend_required' : 'freeze_required';
  return {
    state: { ...reconciledState, status },
    action: { kind: 'submit_step', stepIndex: nextStepIndex, step: nextStep },
  };
}

function eligibleLookupAddresses(
  instructions: readonly TransactionInstruction[],
  payer: PublicKey,
): PublicKey[] {
  const invokedPrograms = new Set(
    instructions.map((instruction) => instruction.programId.toBase58()),
  );
  const signers = new Set<string>([payer.toBase58()]);
  for (const instruction of instructions) {
    for (const account of instruction.keys) {
      if (account.isSigner) signers.add(account.pubkey.toBase58());
    }
  }

  const seen = new Set<string>();
  const addresses: PublicKey[] = [];
  for (const instruction of instructions) {
    for (const account of instruction.keys) {
      const encoded = account.pubkey.toBase58();
      if (signers.has(encoded) || invokedPrograms.has(encoded) || seen.has(encoded)) continue;
      seen.add(encoded);
      addresses.push(account.pubkey);
    }
  }
  return addresses;
}

/**
 * Derives the only table contents permitted for an open-offer atomic fill.
 * Accept-time-only sources/destinations stay static; all remaining eligible
 * accounts are ordered by first instruction appearance and are maker-known.
 */
export function deriveAtomicFillMakerKnownLookupAddresses(input: {
  payer: PublicKeyInitData;
  instructions: readonly TransactionInstruction[];
  canonicalOffer: Uint8Array;
}): PublicKey[] {
  if (input.instructions.length < 2) {
    throw new SolanaClientError('WRONG_INSTRUCTION_ORDER', 'Fill transaction is incomplete.');
  }
  const payer = toPublicKey(input.payer, 'transaction payer');
  const fill = input.instructions.at(-1)!;
  const { canonicalOffer } = decodeFillOfferInstructionData(new Uint8Array(fill.data));
  if (
    canonicalOffer.length !== input.canonicalOffer.length ||
    canonicalOffer.some((byte, index) => byte !== input.canonicalOffer[index])
  ) {
    throw new SolanaClientError('INTENT_MISMATCH', 'Fill bytes differ from the reviewed offer.');
  }

  const offer = decodeCanonicalOffer(input.canonicalOffer);
  const giveNftCount = offer.give.filter((leg) => leg.type === 'nft').length;
  const hasUsdc = offer.give.some((leg) => leg.type === 'spl_token');
  const expectedAccountCount = 11 + (1 + giveNftCount) * 5 + (hasUsdc ? 3 : 0);
  if (fill.keys.length !== expectedAccountCount || !fill.keys[1]?.pubkey.equals(payer)) {
    throw new SolanaClientError(
      'WRONG_ACCOUNTS',
      'Fill accounts do not match the V1 maker-known address layout.',
    );
  }

  const acceptTimeOnly = new Set<string>([fill.keys[11]!.pubkey.toBase58()]);
  for (let index = 0; index < giveNftCount; index += 1) {
    acceptTimeOnly.add(fill.keys[16 + index * 5 + 1]!.pubkey.toBase58());
  }
  if (hasUsdc) {
    acceptTimeOnly.add(fill.keys[16 + giveNftCount * 5 + 1]!.pubkey.toBase58());
  }

  return eligibleLookupAddresses(input.instructions, payer).filter(
    (address) => !acceptTimeOnly.has(address.toBase58()),
  );
}

export type OfferCreationNftLookupSource = Readonly<{
  source: PublicKeyInitData;
  mint: PublicKeyInitData;
  allowlist: AllowlistSelection;
}>;

export type OfferCreationUsdcLookupSource = Readonly<{
  source: PublicKeyInitData;
  mint: PublicKeyInitData;
}>;

export type DeriveOfferCreationAtomicFillLookupAddressesParams = Readonly<{
  programId: PublicKeyInitData;
  expectedClusterGenesisHash: PublicKeyInitData;
  canonicalOffer: Uint8Array;
  targetNftAllowlist: AllowlistSelection;
  giveNfts: readonly OfferCreationNftLookupSource[];
  usdc?: OfferCreationUsdcLookupSource;
}>;

function assertLookupAllowlist(
  programId: PublicKey,
  mint: PublicKey,
  selection: AllowlistSelection,
  label: string,
): PublicKey {
  const key = toPublicKey(selection.key, `${label} allowlist key`);
  if (selection.kind === AllowlistKind.Mint && !key.equals(mint)) {
    throw new SolanaClientError(
      'WRONG_ACCOUNTS',
      `${label} per-mint allowlist key does not match its mint.`,
    );
  }
  return deriveAllowlistEntryPda(programId, selection.kind, key).address;
}

/**
 * Pure offer-publication derivation for the exact ordered frozen ALT contents.
 * It models the mandatory all-destination idempotent ATA prelude without needing
 * a future taker or any accept-time source/destination account.
 */
export async function deriveOfferCreationAtomicFillLookupAddresses(
  input: DeriveOfferCreationAtomicFillLookupAddressesParams,
): Promise<PublicKey[]> {
  const canonicalOffer = new Uint8Array(input.canonicalOffer);
  const offer = decodeCanonicalOffer(canonicalOffer);
  const programId = toPublicKey(input.programId, 'programId');
  if (!toPublicKey(offer.programId, 'offer programId').equals(programId)) {
    throw new SolanaClientError('DOMAIN_MISMATCH', 'Offer program does not match the ALT plan.');
  }
  if (
    !toPublicKey(offer.clusterGenesisHash, 'offer cluster genesis hash').equals(
      toPublicKey(input.expectedClusterGenesisHash, 'expected cluster genesis hash'),
    )
  ) {
    throw new SolanaClientError('DOMAIN_MISMATCH', 'Offer cluster does not match the ALT plan.');
  }
  const maker = toPublicKey(offer.maker, 'offer maker');
  const targetMint = toPublicKey(offer.get[0].mint, 'target NFT mint');
  if (offer.get[0].tokenProgram !== CLASSIC_TOKEN_PROGRAM_ID.toBase58()) {
    throw new SolanaClientError(
      'UNSUPPORTED_TOKEN_PROGRAM',
      'Target NFT is not a classic SPL Token NFT.',
    );
  }
  const giveLegs = offer.give.filter((leg) => leg.type === 'nft');
  if (giveLegs.length !== input.giveNfts.length) {
    throw new SolanaClientError('WRONG_ACCOUNTS', 'Maker NFT ALT sources do not match the offer.');
  }
  const giveMints = input.giveNfts.map((source, index) => {
    const leg = giveLegs[index]!;
    const mint = toPublicKey(source.mint, `maker NFT ${index} mint`);
    if (
      !mint.equals(toPublicKey(leg.mint, `offer maker NFT ${index} mint`)) ||
      leg.tokenProgram !== CLASSIC_TOKEN_PROGRAM_ID.toBase58()
    ) {
      throw new SolanaClientError(
        'WRONG_ACCOUNTS',
        `Maker NFT ${index} ALT source does not match the offer.`,
      );
    }
    return mint;
  });
  const usdcLeg = offer.give.find((leg) => leg.type === 'spl_token');
  if ((usdcLeg === undefined) !== (input.usdc === undefined)) {
    throw new SolanaClientError(
      'WRONG_ACCOUNTS',
      'Maker USDC ALT source does not match the offer.',
    );
  }
  const usdcMint =
    usdcLeg === undefined || input.usdc === undefined
      ? undefined
      : toPublicKey(input.usdc.mint, 'USDC mint');
  if (
    usdcLeg !== undefined &&
    usdcMint !== undefined &&
    !usdcMint.equals(toPublicKey(usdcLeg.mint, 'offer USDC mint'))
  ) {
    throw new SolanaClientError('WRONG_ACCOUNTS', 'Maker USDC ALT mint does not match the offer.');
  }

  const sourceAddresses = [
    ...input.giveNfts.map((source, index) =>
      toPublicKey(source.source, `maker NFT ${index} source`),
    ),
    ...(input.usdc === undefined ? [] : [toPublicKey(input.usdc.source, 'maker USDC source')]),
  ];
  if (new Set(sourceAddresses.map((source) => source.toBase58())).size !== sourceAddresses.length) {
    throw new SolanaClientError('WRONG_ACCOUNTS', 'Maker ALT sources contain a duplicate account.');
  }

  const offerHash = await hashCanonicalOffer(offer);
  const targetDestination = deriveAssociatedTokenAddress({ owner: maker, mint: targetMint });
  const ordered: PublicKey[] = [];
  const seen = new Set<string>();
  const add = (address: PublicKey): void => {
    const encoded = address.toBase58();
    if (seen.has(encoded)) return;
    seen.add(encoded);
    ordered.push(address);
  };

  // Mandatory idempotent ATA prelude, by first instruction/account appearance.
  add(targetDestination);
  add(maker);
  add(targetMint);
  add(SystemProgram.programId);
  add(CLASSIC_TOKEN_PROGRAM_ID);
  for (const mint of giveMints) add(mint);
  if (usdcMint !== undefined) add(usdcMint);

  // Fixed fill roles.
  add(deriveProtocolConfigPda(programId).address);
  add(deriveMakerStatePda(programId, maker).address);
  add(deriveSettlementAuthorityPda(programId).address);
  add(deriveFillReceiptPda(programId, offerHash).address);
  add(deriveCancelReceiptPda(programId, maker, offerHash).address);
  add(SYSVAR_INSTRUCTIONS_PUBKEY);
  add(SYSVAR_CLOCK_PUBKEY);

  // Target and maker-funded dynamic roles; accept-time-only accounts are omitted.
  add(deriveMetadataPda(targetMint).address);
  add(assertLookupAllowlist(programId, targetMint, input.targetNftAllowlist, 'target NFT'));
  for (let index = 0; index < input.giveNfts.length; index += 1) {
    const source = sourceAddresses[index]!;
    const mint = giveMints[index]!;
    if (seen.has(source.toBase58())) {
      throw new SolanaClientError(
        'WRONG_ACCOUNTS',
        `Maker NFT ${index} source aliases another settlement role.`,
      );
    }
    add(source);
    add(deriveMetadataPda(mint).address);
    add(
      assertLookupAllowlist(
        programId,
        mint,
        input.giveNfts[index]!.allowlist,
        `maker NFT ${index}`,
      ),
    );
  }
  if (input.usdc !== undefined) {
    const source = sourceAddresses.at(-1)!;
    if (seen.has(source.toBase58())) {
      throw new SolanaClientError(
        'WRONG_ACCOUNTS',
        'Maker USDC source aliases another settlement role.',
      );
    }
    add(source);
  }
  return ordered;
}

/** Publication gate for a JSON snapshot before it is accepted by API/storage. */
export async function assertOfferCreationAtomicFillLookupSnapshot(
  snapshot: AddressLookupTableSnapshot,
  input: DeriveOfferCreationAtomicFillLookupAddressesParams,
): Promise<void> {
  const expected = await deriveOfferCreationAtomicFillLookupAddresses(input);
  if (snapshot.addresses.length !== expected.length) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Offer lookup-table snapshot length does not match its deterministic role set.',
    );
  }
  const seen = new Set<string>();
  for (let index = 0; index < expected.length; index += 1) {
    const actual = toPublicKey(
      snapshot.addresses[index]!,
      `lookup table snapshot address ${index}`,
    );
    const encoded = actual.toBase58();
    if (seen.has(encoded) || !actual.equals(expected[index]!)) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        `Offer lookup-table snapshot differs from its deterministic role set at index ${index}.`,
      );
    }
    seen.add(encoded);
  }
}

export type AddressLookupTableAuthorityRequirement =
  | Readonly<{ kind: 'frozen' }>
  | Readonly<{ kind: 'authority'; authority: PublicKeyInitData }>;

export type RpcReviewedAddressLookupTable = ReviewedAddressLookupTable &
  Readonly<{
    observedSlot: number;
    authorityRequirement: AddressLookupTableAuthorityRequirement;
  }>;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRpcAccountResponse(raw: unknown): {
  contextSlot: number;
  owner: string;
  executable: boolean;
  data: Uint8Array;
} | null {
  if (!isObject(raw) || raw.jsonrpc !== '2.0') {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC response is invalid.');
  }
  if (isObject(raw.error)) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC request returned an error.');
  }
  if (!isObject(raw.result) || !isObject(raw.result.context)) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC result context is invalid.');
  }
  const contextSlot = raw.result.context.slot;
  if (!Number.isSafeInteger(contextSlot) || (contextSlot as number) < 0) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC context slot is invalid.');
  }
  if (raw.result.value === null) return null;
  if (!isObject(raw.result.value)) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC account value is invalid.');
  }
  const { owner, executable, data } = raw.result.value;
  if (
    typeof owner !== 'string' ||
    typeof executable !== 'boolean' ||
    !Array.isArray(data) ||
    data.length !== 2 ||
    typeof data[0] !== 'string' ||
    data[0].length > 12_000 ||
    data[1] !== 'base64'
  ) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC account encoding is invalid.');
  }
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(data[0]);
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC account data is not valid base64.', cause);
  }
  return { contextSlot: contextSlot as number, owner, executable, data: bytes };
}

function assertAuthority(
  account: AddressLookupTableAccount,
  requirement: AddressLookupTableAuthorityRequirement,
): void {
  const actual = account.state.authority;
  if (requirement.kind === 'frozen') {
    if (actual !== undefined) {
      throw new SolanaClientError(
        'ADDRESS_LOOKUP_MISMATCH',
        'Address lookup table is mutable; signing requires a frozen table.',
      );
    }
    return;
  }
  const expected = toPublicKey(requirement.authority, 'lookup table authority');
  if (actual === undefined || !actual.equals(expected)) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Address lookup table authority is not the reviewed authority.',
    );
  }
}

/** Loads and authenticates an ALT from finalized RPC state. */
export async function loadReviewedAddressLookupTable(input: {
  rpcUrl: string;
  snapshot: AddressLookupTableSnapshot;
  authorityRequirement: AddressLookupTableAuthorityRequirement;
  minContextSlot?: number;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
}): Promise<RpcReviewedAddressLookupTable> {
  const rpcUrl = new URL(input.rpcUrl);
  if (rpcUrl.protocol !== 'http:' && rpcUrl.protocol !== 'https:') {
    throw new SolanaClientError('RPC_ERROR', 'Solana RPC must use HTTP(S).');
  }
  if (
    input.minContextSlot !== undefined &&
    (!Number.isSafeInteger(input.minContextSlot) || input.minContextSlot < 0)
  ) {
    throw new SolanaClientError('RPC_ERROR', 'ALT minimum context slot is invalid.');
  }
  const tableAddress = toPublicKey(input.snapshot.address, 'lookup table address');
  const request = input.fetch ?? globalThis.fetch;
  let response: Response;
  try {
    response = await request(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'desk-alt-review-v1',
        method: 'getAccountInfo',
        params: [
          tableAddress.toBase58(),
          {
            encoding: 'base64',
            commitment: 'finalized',
            ...(input.minContextSlot === undefined ? {} : { minContextSlot: input.minContextSlot }),
          },
        ],
      }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC request failed.', cause);
  }
  if (!response.ok) {
    throw new SolanaClientError('RPC_ERROR', `ALT RPC returned HTTP ${response.status}.`);
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch (cause) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC response is not JSON.', cause);
  }
  const parsed = parseRpcAccountResponse(raw);
  if (parsed === null) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_REQUIRED',
      'Reviewed address lookup table is missing.',
    );
  }
  if (parsed.owner !== AddressLookupTableProgram.programId.toBase58() || parsed.executable) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup table account owner or executable flag is invalid.',
    );
  }
  if (input.minContextSlot !== undefined && parsed.contextSlot < input.minContextSlot) {
    throw new SolanaClientError('RPC_ERROR', 'ALT RPC context is older than the required slot.');
  }

  let account: AddressLookupTableAccount;
  try {
    account = new AddressLookupTableAccount({
      key: tableAddress,
      state: AddressLookupTableAccount.deserialize(parsed.data),
    });
  } catch (cause) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup table account data could not be decoded.',
      cause,
    );
  }
  const reviewed: RpcReviewedAddressLookupTable = {
    account,
    snapshot: input.snapshot,
    observedSlot: parsed.contextSlot,
    authorityRequirement: input.authorityRequirement,
  };
  assertAddressLookupTableSnapshot(reviewed);
  assertAuthority(account, input.authorityRequirement);
  if (
    !Number.isSafeInteger(account.state.lastExtendedSlot) ||
    account.state.lastExtendedSlot < 0 ||
    account.state.lastExtendedSlotStartIndex < 0 ||
    account.state.lastExtendedSlotStartIndex >= account.state.addresses.length
  ) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup table slot metadata is invalid.',
    );
  }
  if (parsed.contextSlot <= account.state.lastExtendedSlot) {
    throw new SolanaClientError(
      'ADDRESS_LOOKUP_MISMATCH',
      'Lookup table extension is not activated in the observed finalized slot.',
    );
  }
  return reviewed;
}

/** Signing-specific shorthand: immutable contents eliminate post-review races. */
export async function loadFrozenAddressLookupTableForSigning(
  input: Omit<Parameters<typeof loadReviewedAddressLookupTable>[0], 'authorityRequirement'>,
): Promise<RpcReviewedAddressLookupTable> {
  return loadReviewedAddressLookupTable({ ...input, authorityRequirement: { kind: 'frozen' } });
}
