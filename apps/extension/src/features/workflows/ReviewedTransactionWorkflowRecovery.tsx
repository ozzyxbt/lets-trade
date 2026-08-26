import { useEffect, useState } from 'react';

import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';
import {
  listRecoverableReviewedTransactionWorkflows,
  sendReviewedWorkflowCommand,
  type RecoverableReviewedWorkflowView,
} from './reviewed-workflow';

export async function recoverReviewedTransactionWorkflow(
  workflow: RecoverableReviewedWorkflowView,
  action: 'observe' | 'acknowledge' | 'abandon',
): Promise<RecoverableReviewedWorkflowView | null> {
  const command =
    action === 'observe'
      ? 'OBSERVE_REVIEWED_TRANSACTION_WORKFLOW'
      : action === 'acknowledge'
        ? 'ACKNOWLEDGE_INTERRUPTED_WALLET_PROMPT'
        : 'ABANDON_REVIEWED_TRANSACTION_WORKFLOW';
  const view = await sendReviewedWorkflowCommand({
    workflowId: workflow.workflowId,
    reviewedTransaction: workflow.reviewedTransaction,
    command,
  });
  return view === null ? null : { ...workflow, view };
}

export function reviewedTransactionRecoveryDisposition(
  workflow: RecoverableReviewedWorkflowView,
): 'observe' | 'acknowledge' | 'abandon' | 'terminal' | null {
  if (['finalized', 'failed', 'needs_rebuild'].includes(workflow.view.orchestration.phase)) {
    return 'terminal';
  }
  if (workflow.view.postSendObservationOnly) return 'observe';
  if (workflow.view.walletPromptInterrupted) return 'acknowledge';
  if (!workflow.view.documentMatches && workflow.view.canAbandon) return 'abandon';
  return null;
}

/**
 * Route-bound MV3/reload recovery. It can only observe an already-attempted
 * exact signature or explicitly abandon an unsent old-document review.
 */
export function ReviewedTransactionWorkflowRecovery({ contextKey }: { contextKey: string }) {
  const [workflows, setWorkflows] = useState<readonly RecoverableReviewedWorkflowView[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setWorkflows([]);
    setError(null);
    void listRecoverableReviewedTransactionWorkflows().then(
      (listed) => {
        if (active) {
          setWorkflows(
            listed.filter(
              ({ view }) =>
                !view.documentMatches ||
                view.postSendObservationOnly ||
                view.walletPromptInterrupted,
            ),
          );
        }
      },
      (cause: unknown) => {
        if (active) {
          setError(cause instanceof Error ? cause.message : 'Transaction recovery is unavailable.');
        }
      },
    );
    return () => {
      active = false;
    };
  }, [contextKey]);

  if (workflows.length === 0 && error === null) return null;
  const run = (
    workflow: RecoverableReviewedWorkflowView,
    action: 'observe' | 'acknowledge' | 'abandon',
  ) => {
    setBusyId(workflow.workflowId);
    setError(null);
    void recoverReviewedTransactionWorkflow(workflow, action).then(
      (updated) => {
        if (updated === null || action !== 'observe') {
          setWorkflows((current) =>
            current.filter((candidate) => candidate.workflowId !== workflow.workflowId),
          );
        } else {
          setWorkflows((current) =>
            current.map((candidate) =>
              candidate.workflowId === workflow.workflowId ? updated : candidate,
            ),
          );
        }
        setBusyId(null);
      },
      (cause: unknown) => {
        setError(cause instanceof Error ? cause.message : 'Transaction recovery failed closed.');
        setBusyId(null);
      },
    );
  };

  return (
    <Card className="space-y-3 border-amber-300/20" data-testid="transaction-workflow-recovery">
      <div>
        <p className="text-sm font-semibold text-amber-100">Persisted transaction recovery</p>
        <p className="mt-1 text-xs leading-relaxed text-slate-400">
          Desk may observe only an exact signature that was already attempted. An unsent workflow
          from an older page can only be abandoned and rebuilt; recovery never signs or resends.
        </p>
      </div>
      {error ? <p className="text-xs text-red-200">{error}</p> : null}
      {workflows.map((workflow) => {
        const { view } = workflow;
        const busy = busyId === workflow.workflowId;
        const disposition = reviewedTransactionRecoveryDisposition(workflow);
        return (
          <div key={workflow.workflowId} className="space-y-2 rounded-xl border border-white/8 p-3">
            <p className="break-all font-mono text-[11px] text-slate-500">{workflow.workflowId}</p>
            {disposition === 'terminal' ? (
              <p className="text-xs text-emerald-200">
                Exact signature recovery: {view.orchestration.phase.replace('_', ' ')}
              </p>
            ) : disposition === 'observe' ? (
              <Button
                className="w-full"
                variant="secondary"
                disabled={busyId !== null}
                onClick={() => run(workflow, 'observe')}
              >
                {busy ? 'Observing exact signature…' : 'Observe prior signature (no resend)'}
              </Button>
            ) : disposition === 'acknowledge' ? (
              <Button
                className="w-full"
                variant="secondary"
                disabled={busyId !== null}
                onClick={() => run(workflow, 'acknowledge')}
              >
                {busy ? 'Abandoning interrupted prompt…' : 'Acknowledge and abandon old review'}
              </Button>
            ) : disposition === 'abandon' ? (
              <Button
                className="w-full"
                variant="secondary"
                disabled={busyId !== null}
                onClick={() => run(workflow, 'abandon')}
              >
                {busy ? 'Abandoning old review…' : 'Abandon and rebuild fresh review'}
              </Button>
            ) : null}
          </div>
        );
      })}
    </Card>
  );
}
