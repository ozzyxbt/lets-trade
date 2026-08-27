import { useEffect, useMemo, useState } from 'react';

import { TRUSTED_WALLET_TRANSPORT_AVAILABLE } from '../../bridge/wallet-transport-policy';
import { Badge } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import type { ProtocolConfigResponse } from '../../lib/api';
import { ReviewedWorkflowControls } from '../workflows/ReviewedWorkflowControls';
import {
  sendReviewedWorkflowCommand,
  type ReviewedWorkflowView,
} from '../workflows/reviewed-workflow';
import {
  prepareNextMakerAltStepReview,
  type MakerWalletBinding,
  type PreparedMakerWorkflowReview,
} from './maker-workflow-review';
import type { PreparedOfferDraft } from './offer-draft';
import {
  buildReviewedOfferSigningCommand,
  signAndPublishReviewedOffer,
} from './reviewed-offer-publication';

type AltStep = Readonly<{
  workflowId: string;
  reviewedTransaction: PreparedMakerWorkflowReview['firstAltStep']['reviewedTransaction'];
  lifecycleState: PreparedMakerWorkflowReview['firstAltStep']['lifecycleState'];
  stepIndex: number;
  totalSteps: number;
  lastValidBlockHeight: number;
  wireSize: number;
}>;

export type MakerWorkflowPageContext = Readonly<{
  tabId: number;
  marketplace: 'collector_crypt' | 'phygitals';
  canonicalUrl: string;
  mint: string;
  routeKey: string;
  economicActionsEnabled: boolean;
}>;

function altWorkflowId(offerHash: string, stepIndex: number, recentBlockhash: string): string {
  return `alt:${offerHash.slice(0, 32)}:${stepIndex}:${recentBlockhash}`;
}

function createWorkflowId(offerHash: string, recentBlockhash: string): string {
  return `create:${offerHash}:${recentBlockhash}`;
}

export function MakerWorkflowSequence({
  prepared,
  config,
  context,
  note,
  makerWorkflows,
}: {
  prepared: PreparedOfferDraft;
  config: ProtocolConfigResponse;
  context: MakerWorkflowPageContext;
  note?: string;
  makerWorkflows: PreparedMakerWorkflowReview;
}) {
  const rpcUrl = import.meta.env.WXT_PUBLIC_SOLANA_RPC_HTTP;
  const cluster = import.meta.env.WXT_PUBLIC_SOLANA_CLUSTER;
  const wallet = useMemo<MakerWalletBinding | null>(() => {
    if (cluster !== 'localnet' && cluster !== 'devnet') return null;
    return {
      tabId: context.tabId,
      origin: new URL(context.routeKey).origin,
      routeKey: context.routeKey,
      targetMint: context.mint,
      address: prepared.canonical.maker,
      chain: cluster === 'localnet' ? 'solana:localnet' : 'solana:devnet',
    };
  }, [cluster, context.mint, context.routeKey, context.tabId, prepared.canonical.maker]);
  const initialAltStep = useMemo<AltStep>(
    () => ({
      workflowId: altWorkflowId(
        prepared.offerHashHex,
        0,
        makerWorkflows.firstAltStep.reviewedTransaction.review.recentBlockhash,
      ),
      reviewedTransaction: makerWorkflows.firstAltStep.reviewedTransaction,
      lifecycleState: makerWorkflows.firstAltStep.lifecycleState,
      stepIndex: 0,
      totalSteps: makerWorkflows.firstAltStep.totalSteps,
      lastValidBlockHeight: makerWorkflows.lastValidBlockHeight,
      wireSize: makerWorkflows.firstAltStep.wireSize,
    }),
    [makerWorkflows, prepared.offerHashHex],
  );
  const [altSteps, setAltSteps] = useState<readonly AltStep[]>([initialAltStep]);
  const [altViews, setAltViews] = useState<Readonly<Record<string, ReviewedWorkflowView | null>>>(
    {},
  );
  const [createView, setCreateView] = useState<ReviewedWorkflowView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [publishedHash, setPublishedHash] = useState<string | null>(null);

  useEffect(() => {
    setAltSteps([initialAltStep]);
    setAltViews({});
    setCreateView(null);
    setError(null);
    setPublishedHash(null);
  }, [initialAltStep]);

  const latestAlt = altSteps[altSteps.length - 1]!;
  const latestAltView = altViews[latestAlt.workflowId] ?? null;
  const latestLifecycle = latestAltView?.altLifecycleState ?? null;
  const altReady =
    latestAltView?.orchestration.phase === 'finalized' && latestLifecycle?.status === 'ready';
  const canPrepareNextAlt =
    latestAltView?.orchestration.phase === 'finalized' &&
    latestLifecycle !== null &&
    latestLifecycle.inFlight === null &&
    (latestLifecycle.status === 'extend_required' || latestLifecycle.status === 'freeze_required');
  const createId = createWorkflowId(
    prepared.offerHashHex,
    makerWorkflows.createPrep.reviewedTransaction.review.recentBlockhash,
  );
  const createFinalized = createView?.orchestration.phase === 'finalized';
  const canPublish =
    createFinalized &&
    altReady &&
    context.economicActionsEnabled &&
    TRUSTED_WALLET_TRANSPORT_AVAILABLE;

  const updateAltView = (workflowId: string, view: ReviewedWorkflowView | null): void => {
    setAltViews((current) =>
      current[workflowId] === view ? current : { ...current, [workflowId]: view },
    );
  };

  const observeLatestAlt = async (): Promise<void> => {
    const next = await sendReviewedWorkflowCommand({
      command: 'OBSERVE_REVIEWED_TRANSACTION_WORKFLOW',
      workflowId: latestAlt.workflowId,
      reviewedTransaction: latestAlt.reviewedTransaction,
    });
    updateAltView(latestAlt.workflowId, next);
  };

  const prepareNextAlt = async (): Promise<void> => {
    if (!rpcUrl || !wallet || !latestLifecycle) {
      setError('ALT continuation requires the exact wallet, cluster, workflow, and RPC binding.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await prepareNextMakerAltStepReview({
        prepared,
        config,
        wallet,
        lifecycleState: latestLifecycle,
        rpcUrl,
      });
      if (next.kind === 'step') {
        const workflowId = altWorkflowId(
          prepared.offerHashHex,
          next.stepIndex,
          next.reviewedTransaction.review.recentBlockhash,
        );
        setAltSteps((current) => [
          ...current,
          {
            workflowId,
            reviewedTransaction: next.reviewedTransaction,
            lifecycleState: next.lifecycleState,
            stepIndex: next.stepIndex,
            totalSteps: next.totalSteps,
            lastValidBlockHeight: next.lastValidBlockHeight,
            wireSize: next.wireSize,
          },
        ]);
        return;
      }
      // Persist activation/finality reconciliation inside the authenticated
      // transaction workflow; never treat a UI-only observation as authority.
      await observeLatestAlt();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'ALT continuation failed closed.');
    } finally {
      setBusy(false);
    }
  };

  const publish = async (): Promise<void> => {
    if (!wallet) {
      setError('Trusted wallet binding is unavailable.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const command = buildReviewedOfferSigningCommand({
        wallet,
        programId: config.programId,
        expectedClusterGenesisHash: config.clusterGenesisHash,
        canonicalOfferBase64: prepared.canonicalBytesBase64,
        createPrepWorkflowId: createId,
        altWorkflowId: latestAlt.workflowId,
        lookupTable: prepared.lookupTableSnapshot,
      });
      const result = await signAndPublishReviewedOffer({
        economicActionsEnabled: context.economicActionsEnabled,
        trustedTransportAvailable: TRUSTED_WALLET_TRANSPORT_AVAILABLE,
        command,
        sourceAccounts: prepared.sourceAccounts,
        lookupTable: prepared.lookupTableSnapshot,
        presentation: {
          ...(note === undefined ? {} : { note }),
          marketplace: context.marketplace,
          pageUrl: context.canonicalUrl,
        },
      });
      setPublishedHash(result.response.offerHash);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Offer publication failed closed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <p className="rounded-xl border border-amber-300/15 bg-amber-300/6 p-3 text-xs leading-relaxed text-amber-100/85">
        Every ALT create/extend/freeze step requires the previous step to finalize, a fresh
        finalized table read, new transaction bytes, and a new explicit review. No step advances
        from a send response alone.
      </p>
      {altSteps.map((step) => (
        <div key={step.workflowId}>
          <p className="mb-2 text-xs font-semibold text-slate-200">
            ALT step {step.stepIndex + 1} of {step.totalSteps} · {step.wireSize} bytes
          </p>
          <ReviewedWorkflowControls
            workflowId={step.workflowId}
            reviewedTransaction={step.reviewedTransaction}
            lastValidBlockHeight={step.lastValidBlockHeight}
            economicActionsEnabled={context.economicActionsEnabled}
            altLifecycleState={step.lifecycleState}
            onViewChange={(view) => updateAltView(step.workflowId, view)}
          />
        </div>
      ))}
      {canPrepareNextAlt ? (
        <Button
          className="w-full"
          variant="secondary"
          disabled={busy}
          onClick={() => void prepareNextAlt()}
        >
          {busy ? 'Reading finalized ALT…' : 'Prepare next finalized ALT step'}
        </Button>
      ) : null}
      {altReady ? <Badge tone="good">ALT frozen, active, and exact</Badge> : null}
      <div>
        <p className="mb-2 text-xs font-semibold text-slate-200">
          Exact narrow approvals · {makerWorkflows.createPrep.wireSize} bytes
        </p>
        <ReviewedWorkflowControls
          workflowId={createId}
          reviewedTransaction={makerWorkflows.createPrep.reviewedTransaction}
          lastValidBlockHeight={makerWorkflows.lastValidBlockHeight}
          economicActionsEnabled={context.economicActionsEnabled}
          onViewChange={setCreateView}
        />
      </div>
      {createFinalized && altReady ? (
        <div className="space-y-2 rounded-xl border border-cyan-300/15 bg-cyan-300/6 p-3 text-xs text-cyan-100/85">
          <p>
            Finalized approvals and the exact frozen ALT are ready. Offer signing rechecks sources,
            delegates, nonce, receipts, expiry, allowlists, config, and document binding immediately
            before and after the wallet prompt.
          </p>
          <Button className="w-full" disabled={busy || !canPublish} onClick={() => void publish()}>
            {canPublish ? 'Sign exact offer and publish idempotently' : 'Trusted signer required'}
          </Button>
        </div>
      ) : null}
      {publishedHash ? (
        <p className="break-all rounded-xl border border-emerald-300/20 bg-emerald-300/8 p-3 font-mono text-xs text-emerald-100">
          Published {publishedHash}
        </p>
      ) : null}
      {error ? (
        <p className="rounded-xl border border-red-300/15 bg-red-300/8 p-3 text-xs text-red-100">
          {error}
        </p>
      ) : null}
    </div>
  );
}
