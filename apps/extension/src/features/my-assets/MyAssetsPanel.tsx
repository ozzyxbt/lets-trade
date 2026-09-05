import { useInfiniteQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { Badge } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';
import { PaginationControls } from '../../components/ui/PaginationControls';
import type { WalletAsset } from '../../lib/api';
import { allowlistedAssetsQueryOptions, uniquePageItems } from '../../lib/paginated-queries';

function short(value: string): string {
  return value.length > 18 ? `${value.slice(0, 8)}…${value.slice(-8)}` : value;
}

function metadataName(asset: WalletAsset): string | null {
  if (
    !asset.metadataJson ||
    typeof asset.metadataJson !== 'object' ||
    Array.isArray(asset.metadataJson)
  ) {
    return null;
  }
  const name = (asset.metadataJson as Record<string, unknown>).name;
  return typeof name === 'string' && name.trim().length > 0 ? name.trim().slice(0, 120) : null;
}

export function MyAssetsPanel({
  address,
  economicActionsEnabled,
  walletChooser,
}: {
  address: string | null;
  economicActionsEnabled: boolean;
  walletChooser: ReactNode;
}) {
  const query = useInfiniteQuery({
    ...allowlistedAssetsQueryOptions(address),
    refetchInterval: 30_000,
  });
  const assets = uniquePageItems(query.data?.pages, (asset) => asset.mint);
  return (
    <div className="space-y-4">
      {walletChooser}
      {!address ? null : query.isLoading ? (
        <Card className="py-8 text-center text-sm text-slate-400">
          Loading public asset projection…
        </Card>
      ) : query.isError && !query.data ? (
        <Card className="py-8 text-center text-sm text-red-200">
          Assets are unavailable. Onchain selection remains disabled.
        </Card>
      ) : assets.length === 0 ? (
        <Card className="py-8 text-center text-sm text-slate-400">
          No allowlisted classic assets were indexed for this wallet.
        </Card>
      ) : (
        assets.map((asset) => (
          <Card key={asset.mint} className="space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-sm font-semibold text-slate-100">
                  {metadataName(asset) ?? 'Allowlisted asset'}
                </p>
                <p className="mt-1 font-mono text-xs text-slate-500">{short(asset.mint)}</p>
              </div>
              <Badge tone={asset.allowlisted ? 'good' : 'warn'}>
                {asset.allowlisted ? 'API candidate' : 'not allowlisted'}
              </Badge>
            </div>
            <p className="text-xs leading-relaxed text-slate-500">
              Selection still re-checks the mint, owner, metadata and allowlist PDA at finalized
              commitment. This API projection is not authorization.
            </p>
            <Button className="w-full" variant="secondary" disabled>
              {economicActionsEnabled ? 'Change offer preference' : 'Preference safety-gated'}
            </Button>
          </Card>
        ))
      )}
      {address && query.data ? (
        <PaginationControls count={assets.length} label="assets" query={query} />
      ) : null}
    </div>
  );
}
