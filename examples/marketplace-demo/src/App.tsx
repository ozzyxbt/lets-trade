import type { InboxItem, OfferListItem } from '@desk/api-client';
import {
  createDeskSwapClient,
  formatUsdcBaseUnits,
  type DeskWalletAdapter,
  type PrepareOfferParams,
} from '@desk/sdk';
import {
  DeskSwapPanel,
  DeskSwapProvider,
  registerDeskSwapElement,
  type MarketplaceCardInfo,
} from '@desk/widget';
import { PublicKey, type Transaction, type VersionedTransaction } from '@solana/web3.js';
import { useEffect, useMemo, useRef, useState } from 'react';

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const USDC_MINT = 'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8';

const MARKETPLACE_COLLECTION_CONTRACT = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const OTHER_MARKETPLACE_COLLECTION = 'US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx';

const TARGET_CARD: MarketplaceCardInfo = {
  mint: '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
  name: '1999 Base Set Charizard Holo #4',
  subtitle: 'PSA 10 Gem Mint · Vaulted Slab #88412',
  collection: MARKETPLACE_COLLECTION_CONTRACT,
};

const DEMO_INVENTORY: readonly MarketplaceCardInfo[] = [
  {
    mint: 'GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq',
    name: 'Umbreon VMAX Alt Art #215',
    subtitle: 'PSA 10 · Evolving Skies',
    collection: MARKETPLACE_COLLECTION_CONTRACT,
  },
  {
    mint: 'LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfcY',
    name: 'Lugia Neo Genesis 1st Ed #9',
    subtitle: 'BGS 9.5 · Vaulted',
    collection: MARKETPLACE_COLLECTION_CONTRACT,
  },
  {
    mint: 'QWmroo4YnnMqYW3cnxWkFdaTxGD3P7vMSzwMHGbUzwF',
    name: 'External Marketplace Card (Filtered Out)',
    subtitle: 'Not in this marketplace contract',
    collection: OTHER_MARKETPLACE_COLLECTION,
  },
];

const DEMO_WALLET_ADDRESS = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const COUNTERPARTY_ADDRESS = 'US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx';

function createSandboxWallet(): DeskWalletAdapter {
  const pubkey = new PublicKey(DEMO_WALLET_ADDRESS);
  return {
    publicKey: pubkey,
    async signMessage() {
      return new Uint8Array(64).fill(7);
    },
    async signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T> {
      return tx;
    },
  };
}

const INITIAL_OFFERS: readonly OfferListItem[] = [
  {
    offerHash: 'a1'.repeat(32),
    maker: COUNTERPARTY_ADDRESS,
    taker: null,
    get: {
      type: 'nft',
      asset: {
        chain: 'solana',
        mint: TARGET_CARD.mint,
        standard: 'metaplex_nft',
        tokenProgram: TOKEN_PROGRAM,
      },
    },
    give: [
      {
        type: 'nft',
        asset: {
          chain: 'solana',
          mint: DEMO_INVENTORY[0]!.mint,
          standard: 'metaplex_nft',
          tokenProgram: TOKEN_PROGRAM,
        },
      },
      {
        type: 'spl_token',
        mint: USDC_MINT,
        amount: '350000000',
        decimals: 6,
      },
    ],
    expiry: String(Math.floor(Date.now() / 1000) + 72_000),
    status: 'open',
    validity: { state: 'valid', reason: null, checkedSlot: '312000000' },
    presentation: {
      note: 'Happy to add a bit more USDC if needed.',
      marketplace: 'vaultcards_demo',
      pageUrl: 'https://vaultcards.example/cards/charizard-psa10',
    },
    advisoryValues: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
];

type IntegrationMode = 'react-widget' | 'web-component' | 'headless-sdk';

export function App() {
  const [mode, setMode] = useState<IntegrationMode>('react-widget');
  const [theme, setTheme] = useState<'light' | 'dark'>('dark');
  const [connected, setConnected] = useState(false);
  const [offers, setOffers] = useState<readonly OfferListItem[]>(INITIAL_OFFERS);
  const [inbox, setInbox] = useState<readonly InboxItem[]>(
    INITIAL_OFFERS.map((offer) => ({ ...offer, direction: 'inbound' as const })),
  );
  const [log, setLog] = useState<string>('Ready — browse offers without connecting a wallet.');
  const webComponentRef = useRef<HTMLDivElement | null>(null);

  const wallet = useMemo(() => (connected ? createSandboxWallet() : null), [connected]);
  const client = useMemo(
    () =>
      createDeskSwapClient({
        marketplace: 'vaultcards_demo',
        collections: [MARKETPLACE_COLLECTION_CONTRACT],
        cardUrlTemplate: 'https://vaultcards.example/cards/{mint}',
        wallet,
      }),
    [wallet],
  );

  useEffect(() => {
    registerDeskSwapElement('desk-swap-widget');
  }, []);

  useEffect(() => {
    if (mode !== 'web-component' || webComponentRef.current === null) return;
    const host = webComponentRef.current;
    host.innerHTML = '';
    const el = document.createElement('desk-swap-widget');
    el.setAttribute('target-mint', TARGET_CARD.mint);
    el.setAttribute('target-name', TARGET_CARD.name ?? '');
    el.setAttribute('marketplace', 'vaultcards_demo');
    el.setAttribute('collections', MARKETPLACE_COLLECTION_CONTRACT);
    el.setAttribute('card-url-template', 'https://vaultcards.example/cards/{mint}');
    el.setAttribute('theme', theme);
    const onConnect = () => {
      setConnected(true);
      setLog('Web Component emitted `desk-connect-wallet` → host connected wallet.');
    };
    el.addEventListener('desk-connect-wallet', onConnect);
    host.appendChild(el);
    return () => {
      el.removeEventListener('desk-connect-wallet', onConnect);
    };
  }, [mode, theme]);

  const handleSandboxCreate = async (params: PrepareOfferParams) => {
    const hash = Array.from(crypto.getRandomValues(new Uint8Array(32)))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    const nowIso = new Date().toISOString();
    const newOffer: OfferListItem = {
      offerHash: hash,
      maker: DEMO_WALLET_ADDRESS,
      taker: params.taker ?? null,
      get: {
        type: 'nft',
        asset: {
          chain: 'solana',
          mint: params.targetMint,
          standard: 'metaplex_nft',
          tokenProgram: TOKEN_PROGRAM,
        },
      },
      give: [
        ...params.giveNfts.map((leg) => ({
          type: 'nft' as const,
          asset: {
            chain: 'solana' as const,
            mint: leg.mint,
            standard: 'metaplex_nft' as const,
            tokenProgram: TOKEN_PROGRAM,
          },
        })),
        ...(params.usdcAmountBaseUnits
          ? [
              {
                type: 'spl_token' as const,
                mint: USDC_MINT,
                amount: params.usdcAmountBaseUnits,
                decimals: 6,
              },
            ]
          : []),
      ],
      expiry: String(Math.floor(Date.now() / 1000) + (params.ttlSeconds ?? 86_400)),
      status: 'open',
      validity: { state: 'valid', reason: null, checkedSlot: '312000100' },
      presentation: {
        note: params.note ?? null,
        marketplace: 'vaultcards_demo',
        pageUrl: 'https://vaultcards.example/cards/charizard-psa10',
      },
      advisoryValues: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    setOffers((current) => [newOffer, ...current]);
    setInbox((current) => [{ ...newOffer, direction: 'outbound' }, ...current]);
    setLog(`Sandbox offer ${hash.slice(0, 10)}… created.`);
    return { offerHash: hash };
  };

  const handleSandboxAccept = async (offerHash: string) => {
    setOffers((current) => current.filter((item) => item.offerHash !== offerHash));
    setInbox((current) =>
      current.map((item) =>
        item.offerHash === offerHash ? { ...item, status: 'settled' as const } : item,
      ),
    );
    const sig = '5'.repeat(64);
    setLog(`Atomic fill settled for ${offerHash.slice(0, 10)}… (all legs in 1 Solana tx).`);
    return { txSignature: sig };
  };

  const handleSandboxCancel = async (offerHash: string) => {
    setOffers((current) => current.filter((item) => item.offerHash !== offerHash));
    setInbox((current) =>
      current.map((item) =>
        item.offerHash === offerHash ? { ...item, status: 'cancelled' as const } : item,
      ),
    );
    const sig = '4'.repeat(64);
    setLog(`CancelReceipt created for ${offerHash.slice(0, 10)}….`);
    return { txSignature: sig };
  };

  const bg = theme === 'dark' ? '#020617' : '#f1f5f9';
  const cardBg = theme === 'dark' ? '#0f172a' : '#ffffff';
  const text = theme === 'dark' ? '#f8fafc' : '#0f172a';
  const muted = theme === 'dark' ? '#94a3b8' : '#475569';
  const border = theme === 'dark' ? '#1e293b' : '#cbd5e1';

  return (
    <div
      style={{
        minHeight: '100vh',
        background: bg,
        color: text,
        fontFamily: 'system-ui, -apple-system, sans-serif',
        padding: '24px 16px',
      }}
    >
      <div
        style={{
          maxWidth: 1020,
          margin: '0 auto',
          display: 'flex',
          flexDirection: 'column',
          gap: 20,
        }}
      >
        <header
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 12,
            borderBottom: `1px solid ${border}`,
            paddingBottom: 16,
          }}
        >
          <div>
            <h1 style={{ margin: 0, fontSize: 22 }}>VaultCards — Reference TCG Marketplace</h1>
            <p style={{ margin: '4px 0 0', color: muted, fontSize: 13 }}>
              Open-source Desk Swap embed demo: switch between Drop-in React Widget, Web Component,
              and Headless SDK.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              style={{
                padding: '8px 12px',
                borderRadius: 8,
                border: `1px solid ${border}`,
                background: cardBg,
                color: text,
                cursor: 'pointer',
              }}
            >
              Theme: {theme}
            </button>
            <button
              type="button"
              onClick={() => setConnected((c) => !c)}
              style={{
                padding: '8px 14px',
                borderRadius: 8,
                border: 'none',
                background: connected ? '#059669' : '#2563eb',
                color: '#ffffff',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {connected
                ? `Wallet: ${DEMO_WALLET_ADDRESS.slice(0, 6)}… (Disconnect)`
                : 'Connect Demo Wallet'}
            </button>
          </div>
        </header>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {(
            [
              ['react-widget', '1. React Drop-in Panel (<DeskSwapPanel />)'],
              ['web-component', '2. Web Component (<desk-swap-widget>)'],
              ['headless-sdk', '3. Headless SDK (Custom Marketplace UI)'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setMode(id)}
              style={{
                padding: '8px 14px',
                borderRadius: 8,
                border: `1px solid ${mode === id ? '#3b82f6' : border}`,
                background: mode === id ? 'rgba(59,130,246,0.16)' : cardBg,
                color: text,
                fontWeight: 600,
                fontSize: 13,
                cursor: 'pointer',
              }}
            >
              {label}
            </button>
          ))}
        </div>

        <main
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
            gap: 20,
            alignItems: 'start',
          }}
        >
          <section
            style={{
              background: cardBg,
              border: `1px solid ${border}`,
              borderRadius: 14,
              padding: 20,
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
            }}
          >
            <div
              style={{
                aspectRatio: '3 / 4',
                maxHeight: 340,
                borderRadius: 12,
                background: 'linear-gradient(135deg, #f97316 0%, #dc2626 50%, #7c2d12 100%)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                padding: 20,
                color: '#fff',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  fontSize: 12,
                  fontWeight: 700,
                }}
              >
                <span>PSA 10 GEM MINT</span>
                <span>VAULTED ON SOLANA</span>
              </div>
              <div>
                <div style={{ fontSize: 24, fontWeight: 800 }}>Charizard Holo #4</div>
                <div style={{ opacity: 0.9, fontSize: 13 }}>1999 Pokémon Base Set</div>
              </div>
            </div>
            <div>
              <h2 style={{ margin: '0 0 4px', fontSize: 18 }}>{TARGET_CARD.name}</h2>
              <p style={{ margin: 0, color: muted, fontSize: 13 }}>{TARGET_CARD.subtitle}</p>
              <p style={{ margin: '8px 0 0', fontFamily: 'monospace', fontSize: 12, color: muted }}>
                Mint: {TARGET_CARD.mint}
              </p>
            </div>
            <div
              style={{
                padding: 10,
                borderRadius: 8,
                background: theme === 'dark' ? '#111827' : '#f8fafc',
                border: `1px solid ${border}`,
                fontSize: 12,
                color: muted,
              }}
            >
              <strong>Event Log:</strong> {log}
            </div>
          </section>

          <section>
            {mode === 'react-widget' && (
              <DeskSwapProvider client={client} wallet={wallet}>
                <DeskSwapPanel
                  targetMint={TARGET_CARD.mint}
                  targetCard={{
                    name: TARGET_CARD.name ?? '',
                    subtitle: TARGET_CARD.subtitle ?? '',
                  }}
                  userInventory={DEMO_INVENTORY}
                  theme={theme}
                  initialOffers={offers}
                  initialInbox={inbox}
                  onCardClick={(mint, url) =>
                    setLog(`Card clicked → routed back to host marketplace: ${url ?? mint}`)
                  }
                  onConnectWallet={() => setConnected(true)}
                  onCustomCreateOffer={handleSandboxCreate}
                  onCustomAcceptOffer={handleSandboxAccept}
                  onCustomCancelOffer={handleSandboxCancel}
                />
              </DeskSwapProvider>
            )}

            {mode === 'web-component' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div ref={webComponentRef} />
                <pre
                  style={{
                    margin: 0,
                    padding: 12,
                    borderRadius: 10,
                    background: cardBg,
                    border: `1px solid ${border}`,
                    fontSize: 12,
                    overflowX: 'auto',
                  }}
                >
                  {`<desk-swap-widget
  api-url="https://api.your-marketplace.example"
  rpc-url="https://api.devnet.solana.com"
  marketplace="your_tcg_marketplace"
  collections="${MARKETPLACE_COLLECTION_CONTRACT}"
  card-url-template="https://yourmarketplace.com/cards/{mint}"
  target-mint="${TARGET_CARD.mint}"
  target-name="${TARGET_CARD.name}"
  theme="${theme}"
></desk-swap-widget>`}
                </pre>
              </div>
            )}

            {mode === 'headless-sdk' && (
              <div
                style={{
                  background: cardBg,
                  border: `1px solid ${border}`,
                  borderRadius: 14,
                  padding: 18,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                }}
              >
                <h3 style={{ margin: 0 }}>Custom Marketplace UI powered by @desk/sdk</h3>
                <p style={{ margin: 0, color: muted, fontSize: 13 }}>
                  Your marketplace keeps 100% control over layout and styling while delegating
                  canonical encoding, Ed25519 signing, frozen ALT planning, and atomic settlement to{' '}
                  <code>@desk/sdk</code>.
                </p>
                {offers.map((offer) => {
                  const usdcLeg = offer.give.find((leg) => leg.type === 'spl_token');
                  const nftCount = offer.give.filter((leg) => leg.type === 'nft').length;
                  return (
                    <div
                      key={offer.offerHash}
                      style={{
                        border: `1px solid ${border}`,
                        borderRadius: 10,
                        padding: 12,
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 10,
                      }}
                    >
                      <div>
                        <div style={{ fontWeight: 600 }}>
                          {nftCount} Vaulted Card{nftCount > 1 ? 's' : ''}
                          {usdcLeg
                            ? ` + ${formatUsdcBaseUnits(usdcLeg.amount, usdcLeg.decimals)} USDC`
                            : ''}
                        </div>
                        <div style={{ fontSize: 12, color: muted }}>
                          Maker {offer.maker.slice(0, 8)}… · 0% protocol fee
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleSandboxAccept(offer.offerHash)}
                        style={{
                          padding: '8px 12px',
                          borderRadius: 8,
                          border: 'none',
                          background: '#2563eb',
                          color: '#fff',
                          fontWeight: 600,
                          cursor: 'pointer',
                        }}
                      >
                        Settle Swap
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </main>
      </div>
    </div>
  );
}
