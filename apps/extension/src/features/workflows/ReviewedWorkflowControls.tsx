import { useEffect, useRef, useState } from 'react';

import type { ReviewedTransactionCommand } from '../../bridge/reviewed-signing';
import { TRUSTED_WALLET_TRANSPORT_AVAILABLE } from '../../bridge/wallet-transport-policy';
import { Badge } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import { sendReviewedWorkflowCommand, type ReviewedWorkflowView } from './reviewed-workflow';

type Command = Parameters<typeof sendReviewedWorkflowCommand>[0]['command'];

function phaseLabel(view: ReviewedWorkflowView): string {
  switch (view.orchestration.phase) {
    case 'awaiting_simulation':
      return 'registered · simulation required';
    case 'awaiting_signature':
      return 'simulation passed · signature required';
    case 'awaiting_send':
      return 'signed · explicit send required';
    case 'confirming':
      return 'sent · finalized confirmation required';
    case 'finalized':
      return 'finalized';
    case 'needs_rebuild':
      return 'expired · rebuild and review required';
    case 'failed':
      return 'stopped';
  }
}

export function ReviewedWorkflowControls({
  workflowId,
  reviewedTransaction,
  lastValidBlockHeight,
  economicActionsEnabled,
  altLifecycleState,
  onViewChange,
}: {
  workflowId: string;
  reviewedTransaction: ReviewedTransactionCommand;
  lastValidBlockHeight: number;
  economicActionsEnabled: boolean;
  altLifecycleState?: unknown;
  onViewChange?(view: ReviewedWorkflowView | null): void;
}) {
  const [view, setView] = useState<ReviewedWorkflowView | null>(null);
  const [loadingExisting, setLoadingExisting] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requiresFreshReview, setRequiresFreshReview] = useState(false);
  const onViewChangeRef = useRef(onViewChange);

  useEffect(() => {
    onViewChangeRef.current = onViewChange;
  }, [onViewChange]);

  useEffect(() => {
    onViewChangeRef.current?.(view);
  }, [view]);

  useEffect(() => {
    let cancelled = false;
    setView(null);
    setError(null);
    setRequiresFreshReview(false);
    setLoadingExisting(true);
    void sendReviewedWorkflowCommand({
      command: 'GET_REVIEWED_TRANSACTION_WORKFLOW',
      workflowId,
      reviewedTransaction,
    })
      .then((next) => {
        if (!cancelled) setView(next);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : 'Workflow recovery failed closed.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingExisting(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reviewedTransaction, workflowId]);

  const run = async (command: Command): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const next = await sendReviewedWorkflowCommand({
        command,
        workflowId,
        reviewedTransaction,
        ...(command === 'PREPARE_REVIEWED_TRANSACTION_WORKFLOW'
          ? {
              lastValidBlockHeight,
              ...(altLifecycleState === undefined ? {} : { altLifecycleState }),
            }
          : {}),
      });
      if (!next) {
        if (
          command === 'ACKNOWLEDGE_INTERRUPTED_WALLET_PROMPT' ||
          command === 'ABANDON_REVIEWED_TRANSACTION_WORKFLOW'
        ) {
          setView(null);
          setRequiresFreshReview(true);
          return;
        }
        throw new Error('Prepared workflow unexpectedly disappeared.');
      }
      setView(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Workflow transition failed closed.');
    } finally {
      setBusy(false);
    }
  };

  const action = view?.action.kind;
  const trustedSignerHandoffPresent =
    view?.trustedSignerHandoffPhase !== null && view?.trustedSignerHandoffPhase !== undefined;
  const trustedSignerRecoveryPending =
    view?.trustedSignerHandoffPhase === 'launch_attempted' ||
    view?.trustedSignerHandoffPhase === 'consumed_pending_ack' ||
    view?.trustedSignerHandoffPhase === 'cancelled_pending_ack';
  const canUseEconomicWorkflow =
    economicActionsEnabled && TRUSTED_WALLET_TRANSPORT_AVAILABLE && view?.documentMatches !== false;
  return (
    <div className="space-y-2 rounded-xl border border-white/10 bg-black/15 p-3 text-xs">
      <div className="flex items-center justify-between gap-3">
        <p className="font-semibold text-slate-100">Persisted transaction workflow</p>
        {view ? (
          <Badge tone={view.orchestration.phase === 'finalized' ? 'good' : 'neutral'}>
            {view.orchestration.phase}
          </Badge>
        ) : null}
      </div>
      <p className="break-all font-mono text-[11px] text-slate-500">{workflowId}</p>
      {view ? <p className="text-slate-300">{phaseLabel(view)}</p> : null}
      {view?.orchestration.unitsConsumed !== null &&
      view?.orchestration.unitsConsumed !== undefined ? (
        <p className="text-slate-400">
          Exact-byte simulation consumed {view.orchestration.unitsConsumed.toLocaleString()} CU.
          Network base fee and any ATA rent are still not represented as zero.
        </p>
      ) : null}
      {view?.orchestration.signature ? (
        <p className="break-all font-mono text-[11px] text-slate-400">
          signature {view.orchestration.signature}
        </p>
      ) : null}
      {error ? (
        <p className="rounded-lg border border-red-300/15 bg-red-300/8 p-2 text-red-100">{error}</p>
      ) : null}
      {!view && !requiresFreshReview ? (
        <Button
          className="w-full"
          variant="secondary"
          disabled={busy || loadingExisting}
          onClick={() => void run('PREPARE_REVIEWED_TRANSACTION_WORKFLOW')}
        >
          {loadingExisting
            ? 'Checking persisted workflow…'
            : busy
              ? 'Validating exact transaction…'
              : 'Register exact reviewed transaction'}
        </Button>
      ) : null}
      {requiresFreshReview ? (
        <p className="rounded-lg border border-amber-300/15 bg-amber-300/8 p-2 text-amber-100">
          The old-document workflow was abandoned. Rebuild fresh transaction bytes, simulate, and
          review them again; Desk will not reuse the prior prompt or blockhash.
        </p>
      ) : null}
      {view && !view.documentMatches && view.canAbandon ? (
        <div className="space-y-2 rounded-lg border border-amber-300/15 bg-amber-300/8 p-2 text-amber-100">
          <p>
            This workflow belongs to an earlier page document and cannot simulate, sign, or send.
          </p>
          <Button
            className="w-full"
            variant="secondary"
            disabled={busy}
            onClick={() => void run('ABANDON_REVIEWED_TRANSACTION_WORKFLOW')}
          >
            {busy ? 'Abandoning old review…' : 'Abandon and rebuild fresh review'}
          </Button>
        </div>
      ) : null}
      {action === 'simulate_exact_unsigned_transaction' && view?.documentMatches ? (
        <Button
          className="w-full"
          variant="secondary"
          disabled={busy}
          onClick={() => void run('SIMULATE_REVIEWED_TRANSACTION_WORKFLOW')}
        >
          {busy ? 'Simulating exact bytes…' : 'Run mandatory exact-byte simulation'}
        </Button>
      ) : null}
      {view && view.documentMatches && trustedSignerRecoveryPending ? (
        <div className="space-y-2 rounded-lg border border-amber-300/15 bg-amber-300/8 p-2 text-amber-100">
          <p>
            A trusted-signer request is already bound to this exact review. Desk will never open a
            second prompt automatically. Return from the signer tab, then explicitly check its
            terminal result; you can also abandon the old attempt and rebuild fresh bytes.
          </p>
          <Button
            className="w-full"
            variant="secondary"
            disabled={busy}
            onClick={() => void run('SIGN_REVIEWED_TRANSACTION_WORKFLOW')}
          >
            {busy ? 'Checking exact signer result…' : 'Check trusted signer result (no new prompt)'}
          </Button>
          {view.trustedSignerHandoffPhase !== 'consumed_pending_ack' ? (
            <Button
              className="w-full"
              variant="secondary"
              disabled={busy}
              onClick={() => void run('ACKNOWLEDGE_INTERRUPTED_WALLET_PROMPT')}
            >
              {busy ? 'Abandoning exact attempt…' : 'Abandon signer attempt and rebuild'}
            </Button>
          ) : null}
        </div>
      ) : null}
      {view?.walletPromptInterrupted && view.documentMatches && !trustedSignerRecoveryPending ? (
        <div className="space-y-2 rounded-lg border border-amber-300/15 bg-amber-300/8 p-2 text-amber-100">
          <p>
            The extension stopped during a wallet prompt. Desk will not re-open it automatically.
            Acknowledge the interruption to abandon this old workflow, then rebuild and review fresh
            bytes. Desk will not reopen the prompt automatically.
          </p>
          <Button
            className="w-full"
            variant="secondary"
            disabled={busy}
            onClick={() => void run('ACKNOWLEDGE_INTERRUPTED_WALLET_PROMPT')}
          >
            {busy ? 'Acknowledging interruption…' : 'Acknowledge interrupted wallet prompt'}
          </Button>
        </div>
      ) : null}
      {action === 'request_wallet_signature' &&
      !view?.walletPromptInterrupted &&
      !trustedSignerHandoffPresent &&
      view?.documentMatches ? (
        <Button
          className="w-full"
          disabled={busy || !canUseEconomicWorkflow}
          onClick={() => void run('SIGN_REVIEWED_TRANSACTION_WORKFLOW')}
        >
          {canUseEconomicWorkflow
            ? 'Open trusted signer review'
            : economicActionsEnabled
              ? 'Trusted signer transport required'
              : 'Signing safety-gated'}
        </Button>
      ) : null}
      {action === 'send_exact_signed_transaction' && view?.postSendObservationOnly ? (
        <Button
          className="w-full"
          variant="secondary"
          disabled={busy}
          onClick={() => void run('OBSERVE_REVIEWED_TRANSACTION_WORKFLOW')}
        >
          {busy ? 'Checking prior signature…' : 'Observe prior signature (no resend)'}
        </Button>
      ) : null}
      {action === 'send_exact_signed_transaction' &&
      !view?.postSendObservationOnly &&
      view?.documentMatches ? (
        <Button
          className="w-full"
          disabled={busy || !canUseEconomicWorkflow}
          onClick={() => void run('SEND_REVIEWED_TRANSACTION_WORKFLOW')}
        >
          {canUseEconomicWorkflow
            ? 'Send exact signed transaction'
            : economicActionsEnabled
              ? 'Trusted signer transport required'
              : 'Sending safety-gated'}
        </Button>
      ) : null}
      {action === 'poll_finalized_signature' ? (
        <Button
          className="w-full"
          variant="secondary"
          disabled={busy}
          onClick={() => void run('OBSERVE_REVIEWED_TRANSACTION_WORKFLOW')}
        >
          {busy ? 'Checking finalized status…' : 'Observe finalized confirmation'}
        </Button>
      ) : null}
      {view?.orchestration.phase === 'finalized' &&
      view.altLifecycleState !== null &&
      view.altLifecycleState.status !== 'ready' ? (
        <Button
          className="w-full"
          variant="secondary"
          disabled={busy}
          onClick={() => void run('OBSERVE_REVIEWED_TRANSACTION_WORKFLOW')}
        >
          {busy ? 'Refreshing finalized ALT…' : 'Refresh finalized ALT reconciliation'}
        </Button>
      ) : null}
      {action === 'rebuild_and_review' ? (
        <p className="rounded-lg border border-amber-300/15 bg-amber-300/8 p-2 text-amber-100">
          Blockhash expired. Fresh bytes must be rebuilt, re-simulated, and reviewed; this workflow
          will never silently retry or re-prompt.
        </p>
      ) : null}
      {action === 'stop' && view?.orchestration.phase === 'failed' ? (
        <p className="rounded-lg border border-red-300/15 bg-red-300/8 p-2 text-red-100">
          Workflow stopped: {view?.orchestration.failure?.code ?? 'unknown error'}.
        </p>
      ) : null}
    </div>
  );
}
