import { Button } from './Button';

export function PaginationControls({
  count,
  label,
  query,
}: {
  count: number;
  label: string;
  query: {
    hasNextPage: boolean;
    isFetching: boolean;
    isError: boolean;
    isFetchNextPageError: boolean;
    fetchNextPage(): Promise<unknown>;
    refetch(): Promise<unknown>;
  };
}) {
  return (
    <div className="space-y-2 text-xs text-slate-400">
      <p aria-live="polite">
        {count} {label} loaded{query.hasNextPage ? ' · more available' : ''}
      </p>
      {query.isError ? (
        <p role="alert" className="text-red-200">
          {query.isFetchNextPageError
            ? 'Could not load the next page. Your loaded items are still shown.'
            : 'Could not refresh this list. Showing previously loaded items.'}
        </p>
      ) : null}
      {query.hasNextPage || query.isError ? (
        <Button
          className="w-full"
          variant="secondary"
          disabled={query.isFetching}
          onClick={() =>
            void (query.isError && !query.isFetchNextPageError
              ? query.refetch()
              : query.fetchNextPage())
          }
        >
          {query.isFetching
            ? 'Loading…'
            : query.isError
              ? `Retry loading ${label}`
              : `Load more ${label}`}
        </Button>
      ) : null}
    </div>
  );
}
