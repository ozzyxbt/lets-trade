import { infiniteQueryOptions } from '@tanstack/react-query';

import { listAllowlistedAssets, listInbox, listOpenOffers } from './api';

function nextCursor(
  lastPage: { nextCursor: string | null },
  _pages: unknown[],
  _pageParam: string | undefined,
  pageParams: (string | undefined)[],
): string | undefined {
  const cursor = lastPage.nextCursor;
  return cursor && !pageParams.includes(cursor) ? cursor : undefined;
}

export function openOffersQueryOptions(mint: string | undefined) {
  return infiniteQueryOptions({
    queryKey: ['offers', 'pages', mint],
    queryFn: ({ signal, pageParam }) => listOpenOffers(mint!, signal, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: nextCursor,
    enabled: Boolean(mint),
    refetchInterval: 15_000,
  });
}

export function inboxQueryOptions(address: string | null) {
  return infiniteQueryOptions({
    queryKey: ['wallet-inbox', 'pages', address],
    queryFn: ({ signal, pageParam }) => listInbox(address!, signal, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: nextCursor,
    enabled: Boolean(address),
    refetchInterval: 15_000,
  });
}

export function allowlistedAssetsQueryOptions(owner: string | null) {
  return infiniteQueryOptions({
    queryKey: ['allowlisted-assets', 'pages', owner],
    queryFn: ({ signal, pageParam }) => listAllowlistedAssets(owner!, signal, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: nextCursor,
    enabled: Boolean(owner),
    staleTime: 15_000,
  });
}

/** Keep server order without duplicate rows when live updates overlap page boundaries. */
export function uniquePageItems<T>(
  pages: readonly { items: readonly T[] }[] | undefined,
  key: (item: T) => string,
): T[] {
  const seen = new Set<string>();
  return (pages ?? []).flatMap((page) =>
    page.items.filter((item) => {
      const id = key(item);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }),
  );
}
