import {
  getTransactionOrchestrationAction,
  parseAddressLookupTableLifecycleState,
  parseTransactionOrchestrationState,
  type AddressLookupTableLifecycleState,
  type TransactionOrchestrationAction,
  type TransactionOrchestrationState,
} from '@desk/solana-client';
import { z } from 'zod';

import {
  ReviewedTransactionCommandSchema,
  type ReviewedTransactionCommand,
} from '../../bridge/reviewed-signing';

const WorkflowRecordSchema = z
  .object({
    workflowId: z.string(),
    reviewedTransaction: z.unknown(),
    orchestration: z.unknown(),
    walletPromptClaim: z
      .object({
        phase: z.literal('prelaunch'),
        requestedAtMs: z.number().int().nonnegative(),
      })
      .strict()
      .nullable()
      .optional(),
    trustedSignerHandoffPhase: z
      .enum(['issued', 'launch_attempted', 'consumed_pending_ack', 'cancelled_pending_ack'])
      .nullable()
      .optional(),
    sendClaim: z.unknown().nullable().optional(),
    altLifecycleState: z.unknown().nullable().optional(),
    expiresAtMs: z.number().int().positive().optional(),
    documentMatches: z.boolean().optional(),
    observationOnly: z.boolean().optional(),
    canAbandon: z.boolean().optional(),
  })
  .strict();

const WorkflowErrorSchema = z
  .object({
    ok: z.literal(false),
    error: z
      .object({
        code: z.string(),
        message: z.string(),
        userCancelled: z.boolean(),
        retryable: z.boolean(),
      })
      .strict(),
  })
  .strict();

const WorkflowSuccessSchema = z
  .object({
    ok: z.literal(true),
    result: z
      .object({
        workflow: WorkflowRecordSchema.nullable(),
        // The UI deliberately derives the action from the strictly parsed
        // orchestration state rather than trusting a second projection.
        action: z.unknown().nullable(),
      })
      .strict(),
  })
  .strict();

const WorkflowResponseSchema = z.union([WorkflowSuccessSchema, WorkflowErrorSchema]);
const WorkflowListResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      result: z.object({ workflows: z.array(WorkflowRecordSchema) }).strict(),
    })
    .strict(),
  WorkflowErrorSchema,
]);

export type ReviewedWorkflowView = Readonly<{
  orchestration: TransactionOrchestrationState;
  action: TransactionOrchestrationAction;
  walletPromptInterrupted: boolean;
  trustedSignerHandoffPhase:
    | 'issued'
    | 'launch_attempted'
    | 'consumed_pending_ack'
    | 'cancelled_pending_ack'
    | null;
  postSendObservationOnly: boolean;
  documentMatches: boolean;
  canAbandon: boolean;
  altLifecycleState: AddressLookupTableLifecycleState | null;
}>;

export type RecoverableReviewedWorkflowView = Readonly<{
  workflowId: string;
  reviewedTransaction: ReviewedTransactionCommand;
  view: ReviewedWorkflowView;
}>;

function sameReviewedTransaction(
  left: ReviewedTransactionCommand,
  right: ReviewedTransactionCommand,
): boolean {
  const stableJson = (value: unknown): string => {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
      .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
      .join(',')}}`;
  };
  return (
    stableJson(ReviewedTransactionCommandSchema.parse(left)) ===
    stableJson(ReviewedTransactionCommandSchema.parse(right))
  );
}

export function parseReviewedWorkflowResponse(
  raw: unknown,
  expected: Readonly<{ workflowId: string; reviewedTransaction: ReviewedTransactionCommand }>,
): ReviewedWorkflowView | null {
  const response = WorkflowResponseSchema.parse(raw);
  if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`);
  if (response.result.workflow === null) return null;

  const record = response.result.workflow;
  const reviewedTransaction = ReviewedTransactionCommandSchema.parse(record.reviewedTransaction);
  const orchestration = parseTransactionOrchestrationState(record.orchestration);
  if (
    record.workflowId !== expected.workflowId ||
    orchestration.operationId !== expected.workflowId ||
    !sameReviewedTransaction(reviewedTransaction, expected.reviewedTransaction)
  ) {
    throw new Error('Persisted workflow does not match this exact reviewed transaction.');
  }
  return {
    orchestration,
    action: getTransactionOrchestrationAction(orchestration),
    walletPromptInterrupted:
      record.walletPromptClaim !== null && record.walletPromptClaim !== undefined,
    trustedSignerHandoffPhase: record.trustedSignerHandoffPhase ?? null,
    postSendObservationOnly:
      (record.sendClaim !== null && record.sendClaim !== undefined) ||
      orchestration.sendAttempts > 0 ||
      orchestration.phase === 'confirming' ||
      record.observationOnly === true,
    documentMatches: record.documentMatches ?? true,
    canAbandon:
      record.canAbandon ??
      !(
        (record.sendClaim !== null && record.sendClaim !== undefined) ||
        orchestration.sendAttempts > 0
      ),
    altLifecycleState:
      record.altLifecycleState === null || record.altLifecycleState === undefined
        ? null
        : parseAddressLookupTableLifecycleState(record.altLifecycleState),
  };
}

export async function sendReviewedWorkflowCommand(input: {
  workflowId: string;
  reviewedTransaction: ReviewedTransactionCommand;
  command:
    | 'GET_REVIEWED_TRANSACTION_WORKFLOW'
    | 'PREPARE_REVIEWED_TRANSACTION_WORKFLOW'
    | 'SIMULATE_REVIEWED_TRANSACTION_WORKFLOW'
    | 'SIGN_REVIEWED_TRANSACTION_WORKFLOW'
    | 'SEND_REVIEWED_TRANSACTION_WORKFLOW'
    | 'OBSERVE_REVIEWED_TRANSACTION_WORKFLOW'
    | 'ACKNOWLEDGE_INTERRUPTED_WALLET_PROMPT'
    | 'ABANDON_REVIEWED_TRANSACTION_WORKFLOW';
  lastValidBlockHeight?: number;
  altLifecycleState?: unknown;
}): Promise<ReviewedWorkflowView | null> {
  if (
    input.command === 'PREPARE_REVIEWED_TRANSACTION_WORKFLOW' &&
    input.lastValidBlockHeight === undefined
  ) {
    throw new Error('Prepared workflow requires an exact last valid block height.');
  }
  const raw = await chrome.runtime.sendMessage(
    input.command === 'PREPARE_REVIEWED_TRANSACTION_WORKFLOW'
      ? {
          type: input.command,
          workflowId: input.workflowId,
          reviewedTransaction: input.reviewedTransaction,
          lastValidBlockHeight: String(input.lastValidBlockHeight),
          expiresAtMs: Date.now() + 10 * 60_000,
          ...(input.altLifecycleState === undefined
            ? {}
            : { altLifecycleState: input.altLifecycleState }),
        }
      : { type: input.command, workflowId: input.workflowId },
  );
  return parseReviewedWorkflowResponse(raw, input);
}

export async function listRecoverableReviewedTransactionWorkflows(): Promise<
  readonly RecoverableReviewedWorkflowView[]
> {
  const response = WorkflowListResponseSchema.parse(
    await chrome.runtime.sendMessage({
      type: 'LIST_RECOVERABLE_REVIEWED_TRANSACTION_WORKFLOWS',
    }),
  );
  if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`);
  return response.result.workflows.map((record) => {
    const reviewedTransaction = ReviewedTransactionCommandSchema.parse(record.reviewedTransaction);
    const view = parseReviewedWorkflowResponse(
      { ok: true, result: { workflow: record, action: null } },
      { workflowId: record.workflowId, reviewedTransaction },
    );
    if (view === null) throw new Error('Listed transaction workflow unexpectedly disappeared.');
    return { workflowId: record.workflowId, reviewedTransaction, view };
  });
}
