import type { TransactionWorkflowRecord } from './workflow-store';

export function isObservationOnlyTransactionWorkflow(record: TransactionWorkflowRecord): boolean {
  return (
    record.sendClaim !== null ||
    record.orchestration.sendAttempts > 0 ||
    record.orchestration.phase === 'confirming' ||
    ['finalized', 'failed', 'needs_rebuild'].includes(record.orchestration.phase)
  );
}

/**
 * Minimal side-panel projection. Transport correlation is extension-private:
 * the UI receives only a phase, never request/capability/claim/digest/tab data.
 */
export function projectPublicTransactionWorkflow(
  record: TransactionWorkflowRecord,
  input: Readonly<{ documentMatches: boolean }>,
): unknown {
  const observationOnly = isObservationOnlyTransactionWorkflow(record);
  return {
    workflowId: record.workflowId,
    reviewedTransaction: record.reviewedTransaction,
    orchestration: record.orchestration,
    walletPromptClaim:
      record.walletPromptClaim === null
        ? null
        : {
            phase: record.walletPromptClaim.phase,
            requestedAtMs: record.walletPromptClaim.requestedAtMs,
          },
    trustedSignerHandoffPhase: record.trustedSignerHandoff?.phase ?? null,
    sendClaim: record.sendClaim,
    altLifecycleState: record.altLifecycleState,
    expiresAtMs: record.expiresAtMs,
    documentMatches: input.documentMatches,
    observationOnly,
    // A signer handoff must first be recovered, terminalized, or explicitly
    // acknowledged through its serialized path; generic removal rejects it.
    canAbandon: !observationOnly && record.trustedSignerHandoff === null,
  };
}
