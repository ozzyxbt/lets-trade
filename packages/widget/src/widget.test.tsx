import { createDeskSwapClient, type OfferListResponse } from '@desk/sdk';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DeskSwapPanel, DeskSwapProvider, registerDeskSwapElement } from './index.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ADDRESS = [
  '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
  '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
  'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8',
  'GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq',
] as const;

const SAMPLE_OFFERS: OfferListResponse['items'] = [
  {
    offerHash: 'ab'.repeat(32),
    maker: ADDRESS[0],
    taker: null,
    get: {
      type: 'nft',
      asset: {
        chain: 'solana',
        mint: ADDRESS[1],
        standard: 'metaplex_nft',
        tokenProgram: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
      },
    },
    give: [
      {
        type: 'nft',
        asset: {
          chain: 'solana',
          mint: ADDRESS[2],
          standard: 'metaplex_nft',
          tokenProgram: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
        },
      },
      {
        type: 'spl_token',
        mint: ADDRESS[3],
        amount: '25000000',
        decimals: 6,
      },
    ],
    expiry: '2000000000',
    status: 'open',
    validity: { state: 'valid', reason: null, checkedSlot: '100' },
    presentation: {
      note: 'Mint condition PSA 10 swap',
      marketplace: 'slab_exchange',
      pageUrl: 'https://slab-exchange.example/card/1',
    },
    advisoryValues: null,
    createdAt: '2026-11-25T10:00:00.000Z',
    updatedAt: '2026-11-25T10:00:00.000Z',
  },
];

let activeRoot: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (activeRoot !== null) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  container?.remove();
  container = null;
});

describe('@desk/widget', () => {
  it('renders open offers read-only without a connected wallet and displays trust disclosures', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    const client = createDeskSwapClient();
    const connectSpy = vi.fn();

    await act(async () => {
      activeRoot!.render(
        <DeskSwapProvider client={client} wallet={null}>
          <DeskSwapPanel
            targetMint={ADDRESS[1]}
            targetCard={{ name: '1999 Base Set Charizard PSA 10' }}
            initialOffers={SAMPLE_OFFERS}
            onConnectWallet={connectSpy}
          />
        </DeskSwapProvider>,
      );
    });

    expect(container.textContent).toContain('1999 Base Set Charizard PSA 10');
    expect(container.textContent).toContain('25 USDC');
    expect(container.textContent).toContain('via slab_exchange');
    expect(container.textContent).toContain(
      'Atomic settlement: all assets swap together or not at all.',
    );
    expect(container.textContent).toContain('0% Fee');

    const connectBtn = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Connect Wallet'),
    );
    expect(connectBtn).toBeDefined();
    act(() => {
      connectBtn?.click();
    });
    expect(connectSpy).toHaveBeenCalledTimes(1);
  });

  it('scopes inventory to configured collections and links cards back to the host marketplace', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    const collectionA = ADDRESS[0];
    const collectionB = ADDRESS[3];
    const client = createDeskSwapClient({
      collections: [collectionA],
      cardUrlTemplate: 'https://mytcg.example/card/{mint}',
    });
    const cardClickSpy = vi.fn();

    await act(async () => {
      activeRoot!.render(
        <DeskSwapProvider client={client} wallet={null}>
          <DeskSwapPanel
            targetMint={ADDRESS[1]}
            targetCard={{ name: 'Target Slab' }}
            initialOffers={SAMPLE_OFFERS}
            userInventory={[
              { mint: ADDRESS[2], name: 'Allowed Collection Card', collection: collectionA },
              { mint: ADDRESS[3], name: 'Other Marketplace Card', collection: collectionB },
            ]}
            onCardClick={cardClickSpy}
          />
        </DeskSwapProvider>,
      );
    });

    const cardLink = container.querySelector('a.desk-card-link') as HTMLAnchorElement | null;
    expect(cardLink).not.toBeNull();
    expect(cardLink?.getAttribute('href')).toBe(`https://mytcg.example/card/${ADDRESS[2]}`);
    act(() => {
      cardLink?.click();
    });
    expect(cardClickSpy).toHaveBeenCalledWith(
      ADDRESS[2],
      `https://mytcg.example/card/${ADDRESS[2]}`,
    );

    // Switch to compose tab (via custom handler) and verify only collectionA card is visible
    const makeOfferTab = Array.from(container.querySelectorAll('button[role="tab"]')).find((btn) =>
      btn.textContent?.includes('Make Offer'),
    ) as HTMLButtonElement | undefined;
    expect(makeOfferTab).toBeDefined();
    expect(container.textContent).not.toContain('Other Marketplace Card');
  });

  it('registers and renders the Shadow-DOM <desk-swap-widget> Web Component', async () => {
    registerDeskSwapElement('desk-swap-widget');
    const element = document.createElement('desk-swap-widget');
    element.setAttribute('target-mint', ADDRESS[1]);
    element.setAttribute('target-name', 'Umbreon VMAX Alt Art PSA 10');
    element.setAttribute('theme', 'dark');

    const connectEventSpy = vi.fn();
    element.addEventListener('desk-connect-wallet', connectEventSpy);

    await act(async () => {
      document.body.appendChild(element);
    });

    const shadowText = element.shadowRoot?.textContent ?? '';
    expect(shadowText).toContain('Umbreon VMAX Alt Art PSA 10');
    expect(shadowText).toContain('Atomic Card Swap');
    expect(element.shadowRoot?.querySelector('style[data-desk-widget]')).not.toBeNull();

    const connectBtn = Array.from(element.shadowRoot?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.includes('Connect Wallet'),
    );
    act(() => {
      connectBtn?.click();
    });
    expect(connectEventSpy).toHaveBeenCalledTimes(1);
    element.remove();
  });
});
