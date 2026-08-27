import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { Badge } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';
import { getOffer, getProtocolConfig, type InboxItem } from '../../lib/api';
import type { ComposerPageContext } from '../compose/OfferComposer';
import { verifyOfferForReview } from '../offers/offer-review';
import { ReviewedWorkflowControls } from '../workflows/ReviewedWorkflowControls';
import { ReviewedLifecyclePublicationControl } from '../workflows/ReviewedLifecyclePublicationControl';
import type { ReviewedWorkflowView } from '../workflows/reviewed-workflow';
import { prepareCancelReview, type PreparedCancelReview } from './cancel-review';

export function CancelReviewPanel({
  item,
  address,
  context,
  onClose,
}: {
  item: InboxItem;
  address: string;
  context: ComposerPageContext | null;
  onClose(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<PreparedCancelReview | null>(null);
  const [workflowView, setWorkflowView] = useState<ReviewedWorkflowView | null>(null);
  const reviewQuery = useQuery({
    queryKey: ['cancel-authenticity', item.offerHash],
    queryFn: async ({ signal }) => {
      const [detail, config] = await Promise.all([
        getOffer(item.offerHash, signal),
        getProtocolConfig(signal),
      ]);
      const verified = await verifyOfferForReview({
        detail,
        config,
        expectedMint: item.get.asset.mint,
        nowUnix: BigInt(Math.floor(Date.now() / 1_000)),
      });
      return { verified, config };
    },
    retry: false,
  });

  const prepare = async (): Promise<void> => {
    const rpcUrl = import.meta.env.WXT_PUBLIC_SOLANA_RPC_HTTP;
    const cluster = import.meta.env.WXT_PUBLIC_SOLANA_CLUSTER;
    if (
      !reviewQuery.data ||
      !context ||
      !rpcUrl ||
      (cluster !== 'localnet' && cluster !== 'devnet')
    ) {
      setError('Open the exact target asset page with configured finalized RPC before cancelling.');
      return;
    }
    setBusy(true);
    setError(null);
    setPrepared(null);
    setWorkflowView(null);
    try {
      setPrepared(
        await prepareCancelReview({
          verified: reviewQuery.data.verified,
          config: reviewQuery.data.config,
          wallet: {
            tabId: context.tabId,
            origin: new URL(context.routeKey).origin,
            routeKey: context.routeKey,
            targetMint: context.mint,
            address,
            chain: cluster === 'localnet' ? 'solana:localnet' : 'solana:devnet',
          },
          rpcUrl,
        }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Cancellation preparation failed closed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="space-y-4 border-red-300/15">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-[11px] uppercase tracking-[0.15em] text-red-200">
            Exact cancellation review
          </p>
          <p className="mt-1 break-all font-mono text-xs text-slate-400">{item.offerHash}</p>
        </div>
        {reviewQuery.data ? <Badge tone="good">maker signature verified</Badge> : null}
      </div>
      {reviewQuery.isLoading ? (
        <p className="text-xs text-slate-400">Authenticating signed canonical offer…</p>
      ) : null}
      {reviewQuery.isError ? (
        <p className="rounded-xl border border-red-300/15 bg-red-300/8 p-3 text-xs text-red-100">
          Canonical bytes, hash, domain, presentation, status, or maker signature failed review.
        </p>
      ) : null}
      {reviewQuery.data ? (
        <div className="space-y-3 text-xs">
          <p className="leading-relaxed text-slate-400">
            Cancellation creates the deterministic onchain cancel receipt for this one offer hash.
            It transfers no NFT or token. Delegate revocation is separate cleanup so a stale source
            cannot roll back the cancellation receipt.
          </p>
          <div className="rounded-xl border border-white/8 p-3">
            <p className="text-slate-500">Maker</p>
            <p className="mt-1 break-all font-mono text-slate-200">
              {reviewQuery.data.verified.canonical.maker}
            </p>
            <p className="mt-2 text-slate-500">Target page required</p>
            <p className="mt-1 break-all font-mono text-slate-200">{item.get.asset.mint}</p>
          </div>
          {address !== item.maker ? (
            <p className="rounded-xl border border-red-300/15 bg-red-300/8 p-3 text-red-100">
              The confirmed Phantom account is not this offer's maker.
            </p>
          ) : null}
          {context?.mint !== item.get.asset.mint ? (
            <p className="rounded-xl border border-amber-300/15 bg-amber-300/8 p-3 text-amber-100">
              Open the exact target asset page before continuing; route and mint are rechecked after
              every wallet prompt.
            </p>
          ) : null}
          {error ? (
            <p className="rounded-xl border border-red-300/15 bg-red-300/8 p-3 text-red-100">
              {error}
            </p>
          ) : null}
          <Button
            className="w-full"
            variant="danger"
            disabled={busy || address !== item.maker || context?.mint !== item.get.asset.mint}
            onClick={() => void prepare()}
          >
            {busy ? 'Reading finalized receipts…' : 'Prepare exact cancel simulation review'}
          </Button>
          {prepared ? (
            <div className="space-y-2 rounded-xl border border-emerald-300/15 bg-emerald-300/6 p-3 text-emerald-50">
              <p className="font-semibold">Cancellation transaction prepared</p>
              <p>Receipts checked at finalized slot {prepared.checkedSlot}.</p>
              <p>No revoke or asset-transfer instruction is included.</p>
              <ReviewedWorkflowControls
                workflowId={`cancel:${item.offerHash}:${prepared.reviewedTransaction.review.recentBlockhash}`}
                reviewedTransaction={prepared.reviewedTransaction}
                lastValidBlockHeight={prepared.lastValidBlockHeight}
                economicActionsEnabled={context?.economicActionsEnabled ?? false}
                onViewChange={setWorkflowView}
              />
              {workflowView?.orchestration.phase === 'finalized' &&
              workflowView.orchestration.signature &&
              context ? (
                <ReviewedLifecyclePublicationControl
                  action="cancel_observation"
                  wallet={{
                    tabId: prepared.reviewedTransaction.tabId,
                    origin: prepared.reviewedTransaction.origin,
                    routeKey: prepared.reviewedTransaction.routeKey,
                    targetMint: prepared.reviewedTransaction.targetMint,
                    address,
                    chain: prepared.reviewedTransaction.chain,
                  }}
                  programId={prepared.reviewedTransaction.review.programId}
                  expectedClusterGenesisHash={
                    prepared.reviewedTransaction.review.expectedClusterGenesisHash
                  }
                  canonicalOfferBase64={reviewQuery.data.verified.detail.canonicalBytesBase64}
                  offerHash={item.offerHash}
                  workflowId={`cancel:${item.offerHash}:${prepared.reviewedTransaction.review.recentBlockhash}`}
                  txSignature={workflowView.orchestration.signature}
                  economicActionsEnabled={context.economicActionsEnabled}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      <Button className="w-full" variant="ghost" onClick={onClose}>
        Back to inbox
      </Button>
    </Card>
  );
}
