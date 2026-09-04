// @vitest-environment jsdom
import { DeskApiClient } from '@desk/api-client';
import { PublicKey } from '@solana/web3.js';
import { InfiniteQueryObserver, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OfferComposer } from '../../src/features/compose/OfferComposer';
import { InboxPanel } from '../../src/features/inbox/InboxPanel';
import { MyAssetsPanel } from '../../src/features/my-assets/MyAssetsPanel';
import {
  listAllowlistedAssets,
  listInbox,
  listOpenOffers,
  type InboxItem,
  type WalletAsset,
} from '../../src/lib/api';
import {
  allowlistedAssetsQueryOptions,
  openOffersQueryOptions,
  uniquePageItems,
} from '../../src/lib/paginated-queries';

const address = (value: number) => new PublicKey(new Uint8Array(32).fill(value)).toBase58();
const OWNER = address(201);
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

function asset(index: number, owner = OWNER): WalletAsset {
  return {
    mint: address(index),
    collectionMint: null,
    collectionVerified: false,
    standard: 'metaplex_nft',
    tokenProgram: TOKEN,
    metadataJson: { name: `Asset ${index}` },
    owner,
    ownerSlot: '42',
    capability: 'classic',
    allowlisted: true,
    updatedAt: '2026-09-05T00:00:00.000Z',
  };
}

function inboxItem(index: number): InboxItem {
  return {
    offerHash: index.toString(16).padStart(64, '0'),
    maker: OWNER,
    taker: null,
    get: {
      type: 'nft',
      asset: { chain: 'solana', mint: address(202), standard: 'metaplex_nft', tokenProgram: TOKEN },
    },
    give: [
      {
        type: 'nft',
        asset: {
          chain: 'solana',
          mint: address(index),
          standard: 'metaplex_nft',
          tokenProgram: TOKEN,
        },
      },
    ],
    expiry: '2000000000',
    status: 'open',
    validity: { state: 'valid', reason: null, checkedSlot: '42' },
    presentation: { note: `Offer ${index}`, marketplace: null, pageUrl: null },
    advisoryValues: null,
    createdAt: '2026-09-05T00:00:00.000Z',
    updatedAt: '2026-09-05T00:00:00.000Z',
    direction: 'outbound',
  };
}

let client: QueryClient;
let container: HTMLDivElement;
let root: Root | undefined;

beforeEach(() => {
  vi.stubEnv('WXT_PUBLIC_API_URL', 'https://api.example.test');
  vi.stubEnv('WXT_PUBLIC_SOLANA_RPC_HTTP', '');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  container = document.createElement('div');
  document.body.append(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  client.clear();
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function render(node: ReactNode): Promise<void> {
  root ??= createRoot(container);
  await act(async () => root!.render(createElement(QueryClientProvider, { client }, node)));
}

async function expectText(text: string): Promise<void> {
  await vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain(text);
  });
}

async function clickButton(label: string): Promise<void> {
  const button = [...container.querySelectorAll('button')].find(
    (item) => item.textContent === label,
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

describe('cursor pagination', () => {
  it('forwards opaque cursors and abort signals through all three API helpers', async () => {
    const offers = vi
      .spyOn(DeskApiClient.prototype, 'listOffers')
      .mockResolvedValue({ items: [], nextCursor: null });
    const inbox = vi
      .spyOn(DeskApiClient.prototype, 'listInbox')
      .mockResolvedValue({ items: [], nextCursor: null });
    const assets = vi
      .spyOn(DeskApiClient.prototype, 'listAssets')
      .mockResolvedValue({ items: [], nextCursor: null });
    const { signal } = new AbortController();
    await listOpenOffers(address(1), signal, 'offer/cursor+2');
    await listInbox(OWNER, signal, 'inbox/cursor+2');
    await listAllowlistedAssets(OWNER, signal, 'asset/cursor+2');
    expect(offers).toHaveBeenCalledWith(
      { mint: address(1), status: 'open', cursor: 'offer/cursor+2' },
      { signal },
    );
    expect(inbox).toHaveBeenCalledWith(
      { address: OWNER, limit: 100, cursor: 'inbox/cursor+2' },
      { signal },
    );
    expect(assets).toHaveBeenCalledWith(
      { owner: OWNER, allowlisted: true, limit: 100, cursor: 'asset/cursor+2' },
      { signal },
    );
  });

  it('loads every offers cursor, deduplicates overlapping pages and stops on a repeated cursor', async () => {
    const request = vi
      .spyOn(DeskApiClient.prototype, 'listOffers')
      .mockResolvedValueOnce({ items: [inboxItem(1)], nextCursor: 'next' })
      .mockResolvedValueOnce({ items: [inboxItem(1), inboxItem(2)], nextCursor: 'third' })
      .mockResolvedValueOnce({ items: [inboxItem(3)], nextCursor: 'next' });
    const observer = new InfiniteQueryObserver(client, openOffersQueryOptions(address(202)));
    const unsubscribe = observer.subscribe(() => {});
    try {
      await observer.refetch();
      await observer.fetchNextPage();
      await observer.fetchNextPage();
      const result = observer.getCurrentResult();
      expect(uniquePageItems(result.data?.pages, (item) => item.offerHash)).toHaveLength(3);
      expect(request.mock.calls.map(([input]) => input.cursor)).toEqual([
        undefined,
        'next',
        'third',
      ]);
      expect(result.hasNextPage).toBe(false);
      observer.setOptions(openOffersQueryOptions(address(203)));
      expect(observer.getCurrentResult().data).toBeUndefined();
    } finally {
      unsubscribe();
    }
  });

  it('keeps the first 100 assets after a page error and allows retry past the former cap', async () => {
    vi.spyOn(DeskApiClient.prototype, 'listAssets')
      .mockResolvedValueOnce({
        items: Array.from({ length: 100 }, (_, i) => asset(i + 1)),
        nextCursor: 'after100',
      })
      .mockRejectedValueOnce(new Error('temporary outage'))
      .mockResolvedValueOnce({ items: [asset(100), asset(101)], nextCursor: null });
    await render(
      createElement(MyAssetsPanel, {
        address: OWNER,
        economicActionsEnabled: false,
        walletChooser: null,
      }),
    );
    await expectText('100 assets loaded · more available');
    await clickButton('Load more assets');
    await expectText('Could not load the next page');
    expect(container.textContent).toContain('100 assets loaded');
    await clickButton('Retry loading assets');
    await expectText('101 assets loaded');
    expect(
      [...container.querySelectorAll('p')].filter((item) => item.textContent === 'Asset 100'),
    ).toHaveLength(1);
    expect(container.textContent).not.toContain('Load more assets');
  });

  it('aborts an old wallet page and never displays its late response under a new wallet', async () => {
    let oldSignal: AbortSignal | undefined;
    let resolveOld: ((value: { items: WalletAsset[]; nextCursor: null }) => void) | undefined;
    vi.spyOn(DeskApiClient.prototype, 'listAssets').mockImplementation((input, options) => {
      if (input.owner !== OWNER)
        return Promise.resolve({ items: [asset(102, input.owner)], nextCursor: null });
      if (input.cursor === undefined)
        return Promise.resolve({ items: [asset(1)], nextCursor: 'next' });
      oldSignal = options?.signal;
      return new Promise((resolve) => {
        resolveOld = resolve;
      });
    });
    await render(
      createElement(MyAssetsPanel, {
        address: OWNER,
        economicActionsEnabled: false,
        walletChooser: null,
      }),
    );
    await expectText('1 assets loaded');
    await clickButton('Load more assets');
    await render(
      createElement(MyAssetsPanel, {
        address: address(202),
        economicActionsEnabled: false,
        walletChooser: null,
      }),
    );
    await expectText('Asset 102');
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => resolveOld!({ items: [asset(99)], nextCursor: null }));
    expect(container.textContent).not.toContain('Asset 99');
    expect(container.textContent).not.toMatch(/Asset 1\b/);
  });

  it('loads inbox offers beyond the first 100 without duplicate cards', async () => {
    vi.spyOn(DeskApiClient.prototype, 'listInbox')
      .mockResolvedValueOnce({
        items: Array.from({ length: 100 }, (_, i) => inboxItem(i + 1)),
        nextCursor: 'after100',
      })
      .mockResolvedValueOnce({ items: [inboxItem(100), inboxItem(101)], nextCursor: null });
    await render(createElement(InboxPanel, { address: OWNER, economicActionsEnabled: false }));
    await expectText('100 offers loaded · more available');
    await clickButton('Load more offers');
    await expectText('101 offers loaded');
    expect(container.textContent?.match(/Offer 100\b/g)).toHaveLength(1);
    expect(container.textContent).toContain('Offer 101');
  });

  it('lets the composer find and select a classic NFT after 100 ineligible assets', async () => {
    vi.spyOn(DeskApiClient.prototype, 'listAssets')
      .mockResolvedValueOnce({
        items: Array.from({ length: 100 }, (_, i) => ({ ...asset(i + 1), standard: 'core_nft' })),
        nextCursor: 'after100',
      })
      .mockResolvedValueOnce({ items: [asset(101)], nextCursor: null });
    vi.spyOn(DeskApiClient.prototype, 'config').mockResolvedValue({
      chain: 'solana',
      cluster: 'localnet',
      clusterGenesisHash: address(203),
      programId: address(204),
      usdcMint: address(205),
      allowedTokenPrograms: [TOKEN],
      maxGiveNfts: 2,
      maxOfferTtlSeconds: 86400,
      feeBps: 0,
      commitment: 'confirmed',
      finality: 'finalized',
    });
    await render(
      createElement(OfferComposer, {
        maker: OWNER,
        context: {
          tabId: 1,
          marketplace: 'collector_crypt',
          canonicalUrl: 'https://collectorcrypt.com/assets/solana/example',
          routeKey: 'https://collectorcrypt.com/assets/solana/example',
          mint: address(202),
          standardHint: 'classic_nft',
          economicActionsEnabled: false,
        },
        onClose: () => {},
      }),
    );
    await expectText('0 candidates loaded · more available');
    await clickButton('Load more candidates');
    await expectText('1 candidates loaded');
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox).not.toBeNull();
    await act(async () => checkbox!.click());
    expect(checkbox!.checked).toBe(true);
    expect(container.textContent).toContain('1/2');
    expect(client.getQueryData(allowlistedAssetsQueryOptions(OWNER).queryKey)).toBeDefined();
  });
});
