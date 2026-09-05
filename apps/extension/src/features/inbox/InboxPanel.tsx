import { useInfiniteQuery } from '@tanstack/react-query';

import { Badge } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';
import { PaginationControls } from '../../components/ui/PaginationControls';
import type { InboxItem } from '../../lib/api';
import { inboxQueryOptions, uniquePageItems } from '../../lib/paginated-queries';

function short(value: string): string {
  return value.length > 18 ? `${value.slice(0, 8)}…${value.slice(-8)}` : value;
}

function statusTone(status: InboxItem['status']): 'neutral' | 'good' | 'warn' {
  if (status === 'settled') return 'good';
  if (status === 'open') return 'neutral';
  return 'warn';
}

function legSummary(item: InboxItem): string {
  return item.give
    .map((leg) =>
      leg.type === 'nft' ? `NFT ${short(leg.asset.mint)}` : `${leg.amount} USDC base units`,
    )
    .join(' + ');
}

function lifecycleReason(item: InboxItem): string {
  if (item.status === 'stale') return item.validity.reason ?? 'Fresh chain checks failed.';
  if (item.status === 'fill_pending' || item.status === 'accepted') {
    return 'A submitted transaction is confirming or awaiting indexer convergence.';
  }
  if (item.status === 'settled') return 'Finalized settlement evidence was indexed.';
  if (item.status === 'cancelled') return 'Finalized cancellation evidence was indexed.';
  if (item.status === 'expired') return 'The offer passed its signed expiry.';
  return 'Open; fresh chain preflight is still required before any action.';
}

export function InboxPanel({
  address,
  economicActionsEnabled,
  onReviewCancel,
}: {
  address: string | null;
  economicActionsEnabled: boolean;
  onReviewCancel?(item: InboxItem): void;
}) {
  const query = useInfiniteQuery(inboxQueryOptions(address));
  const items = uniquePageItems(query.data?.pages, (item) => `${item.direction}:${item.offerHash}`);
  if (!address) {
    return (
      <Card className="py-8 text-center text-sm text-slate-400">
        Enter a public Solana address to load its inbound and outbound offers.
      </Card>
    );
  }
  if (query.isLoading) {
    return <Card className="py-8 text-center text-sm text-slate-400">Loading inbox…</Card>;
  }
  if (query.isError && !query.data) {
    return (
      <Card className="py-8 text-center text-sm text-red-200">
        Inbox is temporarily unavailable. No lifecycle action is enabled.
      </Card>
    );
  }
  return (
    <div className="space-y-3">
      {items.length === 0 ? (
        <Card className="py-8 text-center text-sm text-slate-400">No offers yet.</Card>
      ) : null}
      {items.map((item) => (
        <Card key={`${item.direction}:${item.offerHash}`} className="space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-[11px] uppercase tracking-[0.14em] text-slate-500">
                {item.direction}
              </p>
              <p className="mt-1 text-sm font-semibold text-slate-100">{legSummary(item)}</p>
            </div>
            <Badge tone={statusTone(item.status)}>{item.status.replace('_', ' ')}</Badge>
          </div>
          <div className="space-y-1 text-xs leading-relaxed text-slate-400">
            <p>Target NFT {short(item.get.asset.mint)}</p>
            <p>{lifecycleReason(item)}</p>
            {item.presentation.note ? (
              <p className="rounded-lg border border-white/8 p-2">
                {item.presentation.note}{' '}
                <span className="text-slate-600">(offchain, unsigned note)</span>
              </p>
            ) : null}
          </div>
          {item.direction === 'outbound' && item.status === 'open' ? (
            <Button
              className="w-full"
              variant="danger"
              disabled={!onReviewCancel}
              onClick={() => onReviewCancel?.(item)}
            >
              Review exact cancellation{economicActionsEnabled ? '' : ' (signing safety-gated)'}
            </Button>
          ) : null}
        </Card>
      ))}
      {query.data ? <PaginationControls count={items.length} label="offers" query={query} /> : null}
    </div>
  );
}
