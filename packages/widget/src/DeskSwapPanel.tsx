import type { InboxItem, OfferListItem } from '@desk/api-client';
import {
  ATOMIC_SETTLEMENT_COPY,
  formatUsdcBaseUnits,
  parseUsdcDecimalToBaseUnits,
  resolveMarketplaceCardUrl,
  type AcceptOfferResult,
  type CancelOfferResult,
  type CreateOfferResult,
  type PrepareOfferParams,
} from '@desk/sdk';
import { useEffect, useMemo, useState } from 'react';

import {
  useAllowlistedAssets,
  useAssetOffers,
  useDeskInbox,
  useDeskSwap,
  useDeskSwapActions,
} from './context.js';
import { ensureDeskWidgetStyles } from './styles.js';

export type MarketplaceCardInfo = Readonly<{
  mint: string;
  name?: string;
  subtitle?: string;
  /** Verified collection / contract address used when scoping to marketplace contracts. */
  collection?: string;
  imageUrl?: string;
}>;

export type DeskWidgetTab = 'offers' | 'compose' | 'inbox';

export type DeskSwapPanelProps = Readonly<{
  /** Target vaulted collectible mint displayed on the host marketplace card page. */
  targetMint: string;
  /** Optional display metadata for the target collectible (advisory only). */
  targetCard?: Omit<MarketplaceCardInfo, 'mint'>;
  /**
   * Optional verified collection / contract addresses belonging to this marketplace.
   * When set (here or on `DeskSwapProvider`), only NFTs from these contracts are shown.
   */
  collections?: readonly string[];
  /**
   * Optional marketplace card URL template (e.g. `"https://shop.example/cards/{mint}"`
   * or `"/cards/{mint}"`). Every card mint rendered inside the widget links directly
   * back to the host marketplace's card detail page.
   */
  cardUrlTemplate?: string;
  /** Optional SPA click callback when a user clicks a card link inside the widget. */
  onCardClick?: (mint: string, url: string | null) => void;
  /** Optional marketplace-supplied inventory of swappable cards owned by the user. */
  userInventory?: readonly MarketplaceCardInfo[];
  /** Optional marketplace page URL attached as off-chain presentation metadata. */
  pageUrl?: string;
  /** Light or dark color scheme (further customizable via `--desk-*` CSS variables). */
  theme?: 'light' | 'dark';
  /** Initial active tab. Defaults to `'offers'`. */
  defaultTab?: DeskWidgetTab;
  /** Maximum maker NFTs allowed in one swap basket (defaults to 2). */
  maxGiveNfts?: number;
  /** Invoked when a disconnected user clicks Connect Wallet inside the widget. */
  onConnectWallet?: () => void;
  /** Optional custom handler overriding offer creation (useful for demo/sandbox mode). */
  onCustomCreateOffer?: (params: PrepareOfferParams) => Promise<{ readonly offerHash: string }>;
  /** Optional custom handler overriding offer acceptance (useful for demo/sandbox mode). */
  onCustomAcceptOffer?: (offerHash: string) => Promise<{ readonly txSignature: string }>;
  /** Optional custom handler overriding offer cancellation (useful for demo/sandbox mode). */
  onCustomCancelOffer?: (offerHash: string) => Promise<{ readonly txSignature: string }>;
  /** Optional preloaded offers (used for SSR or interactive demo mode without an API). */
  initialOffers?: readonly OfferListItem[];
  /** Optional preloaded inbox items (used for interactive demo mode without an API). */
  initialInbox?: readonly InboxItem[];
  /** Callbacks emitted after real on-chain flows complete. */
  onOfferCreated?: (result: CreateOfferResult) => void;
  onOfferAccepted?: (result: AcceptOfferResult) => void;
  onOfferCancelled?: (result: CancelOfferResult) => void;
  /** Optional root for injecting scoped styles (used internally by Shadow-DOM Web Component). */
  styleRoot?: Document | ShadowRoot;
}>;

function shortAddress(address: string): string {
  if (address.length <= 12) return address;
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

function formatExpiry(expiryUnix: string): string {
  const seconds = Number(expiryUnix);
  if (!Number.isFinite(seconds)) return expiryUnix;
  const date = new Date(seconds * 1000);
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function stageLabel(stage: string | null): string {
  switch (stage) {
    case 'preparing':
      return 'Preparing canonical V1 offer…';
    case 'approving_tokens':
      return 'Approve token delegation in wallet…';
    case 'creating_lookup_table':
      return 'Creating frozen Address Lookup Table…';
    case 'signing_offer':
      return 'Sign 48-byte offer envelope in wallet…';
    case 'publishing':
      return 'Publishing offer to discovery API…';
    case 'fetching_offer':
      return 'Loading canonical offer…';
    case 'verifying_offer':
      return 'Verifying maker signature & domain…';
    case 'building_transaction':
      return 'Building deterministic atomic transaction…';
    case 'simulating':
      return 'Simulating atomic settlement…';
    case 'signing':
      return 'Sign atomic swap in wallet…';
    case 'confirming':
      return 'Confirming on Solana…';
    case 'recording_observation':
      return 'Recording lifecycle observation…';
    default:
      return 'Working…';
  }
}

export function DeskSwapPanel({
  targetMint,
  targetCard,
  collections: propCollections,
  cardUrlTemplate,
  onCardClick,
  userInventory,
  pageUrl,
  theme = 'light',
  defaultTab = 'offers',
  maxGiveNfts = 2,
  onConnectWallet,
  onCustomCreateOffer,
  onCustomAcceptOffer,
  onCustomCancelOffer,
  initialOffers,
  initialInbox,
  onOfferCreated,
  onOfferAccepted,
  onOfferCancelled,
  styleRoot,
}: DeskSwapPanelProps) {
  const { client, walletAddress } = useDeskSwap();
  const [activeTab, setActiveTab] = useState<DeskWidgetTab>(defaultTab);
  const [selectedMints, setSelectedMints] = useState<string[]>([]);
  const [manualMint, setManualMint] = useState('');
  const [usdcInput, setUsdcInput] = useState('');
  const [ttlSeconds, setTtlSeconds] = useState(86_400);
  const [note, setNote] = useState('');
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(
    null,
  );
  const [customBusy, setCustomBusy] = useState(false);

  const effectiveCollections = useMemo(
    () => propCollections ?? client.getCollections(),
    [client, propCollections],
  );

  const resolveCardHref = (mint: string): string | null =>
    cardUrlTemplate !== undefined
      ? resolveMarketplaceCardUrl(cardUrlTemplate, mint)
      : client.resolveCardUrl(mint);

  const renderCardLabel = (mint: string, label: string) => {
    const href = resolveCardHref(mint);
    if (href === null && onCardClick === undefined) {
      return <span>{label}</span>;
    }
    return (
      <a
        className="desk-card-link"
        href={href ?? '#'}
        onClick={(event) => {
          if (onCardClick !== undefined) {
            event.preventDefault();
            onCardClick(mint, href);
          }
        }}
      >
        {label}
      </a>
    );
  };

  useEffect(() => {
    if (typeof document !== 'undefined') {
      ensureDeskWidgetStyles(styleRoot ?? document);
    }
  }, [styleRoot]);

  const offersQuery = useAssetOffers(targetMint, {
    status: 'open',
    enabled: initialOffers === undefined,
  });
  const inboxQuery = useDeskInbox(walletAddress, {
    enabled: initialInbox === undefined,
  });
  const assetsQuery = useAllowlistedAssets(walletAddress, {
    ...(effectiveCollections.length === 0 ? {} : { collections: effectiveCollections }),
    enabled: userInventory === undefined,
  });
  const actions = useDeskSwapActions();

  const offers = initialOffers ?? offersQuery.data?.items ?? [];
  const inboxItems = initialInbox ?? inboxQuery.data?.items ?? [];

  const availableInventory: readonly MarketplaceCardInfo[] = useMemo(() => {
    const allowedCollections =
      effectiveCollections.length > 0 ? new Set(effectiveCollections) : null;
    if (userInventory !== undefined) {
      return allowedCollections === null
        ? userInventory
        : userInventory.filter(
            (item) => item.collection !== undefined && allowedCollections.has(item.collection),
          );
    }
    return (assetsQuery.data?.items ?? [])
      .filter(
        (asset) =>
          allowedCollections === null ||
          (asset.collectionVerified &&
            asset.collectionMint !== null &&
            allowedCollections.has(asset.collectionMint)),
      )
      .map((asset) => ({
        mint: asset.mint,
        name: `Vaulted Card ${shortAddress(asset.mint)}`,
        ...(asset.collectionMint === null ? {} : { collection: asset.collectionMint }),
        subtitle: asset.collectionMint
          ? `Collection ${shortAddress(asset.collectionMint)}`
          : 'Allowlisted',
      }));
  }, [assetsQuery.data?.items, effectiveCollections, userInventory]);

  const inventoryByMint = useMemo(
    () => new Map(availableInventory.map((item) => [item.mint, item])),
    [availableInventory],
  );

  const usdcValidation = useMemo(() => {
    const trimmed = usdcInput.trim();
    if (trimmed.length === 0) return { valid: true as const, baseUnits: undefined };
    try {
      const baseUnits = parseUsdcDecimalToBaseUnits(trimmed, 6);
      return { valid: true as const, baseUnits };
    } catch (error) {
      return {
        valid: false as const,
        message: error instanceof Error ? error.message : 'Invalid USDC amount',
      };
    }
  }, [usdcInput]);

  const toggleMint = (mint: string) => {
    setFeedback(null);
    setSelectedMints((current) => {
      if (current.includes(mint)) {
        return current.filter((item) => item !== mint);
      }
      if (current.length >= maxGiveNfts) {
        return current;
      }
      return [...current, mint];
    });
  };

  const addManualMint = () => {
    const trimmed = manualMint.trim();
    if (!trimmed || trimmed === targetMint || selectedMints.includes(trimmed)) return;
    if (selectedMints.length >= maxGiveNfts) return;
    setSelectedMints((current) => [...current, trimmed]);
    setManualMint('');
  };

  const handleCreateOffer = async () => {
    setFeedback(null);
    if (selectedMints.length === 0) {
      setFeedback({ kind: 'error', message: 'Select at least one allowlisted card to offer.' });
      return;
    }
    if (!usdcValidation.valid) {
      setFeedback({ kind: 'error', message: usdcValidation.message });
      return;
    }
    const params: PrepareOfferParams = {
      targetMint,
      giveNfts: selectedMints.map((mint) => ({ mint })),
      ...(usdcValidation.baseUnits === undefined
        ? {}
        : { usdcAmountBaseUnits: usdcValidation.baseUnits }),
      ttlSeconds,
      ...(note.trim().length > 0 ? { note: note.trim() } : {}),
      ...(pageUrl !== undefined ? { pageUrl } : {}),
    };

    try {
      if (onCustomCreateOffer !== undefined) {
        setCustomBusy(true);
        const created = await onCustomCreateOffer(params);
        setFeedback({
          kind: 'success',
          message: `Offer ${shortAddress(created.offerHash)} created and published.`,
        });
      } else {
        const result = await actions.createOffer(params);
        onOfferCreated?.(result);
        setFeedback({
          kind: 'success',
          message: `Offer ${shortAddress(result.offerHash)} created (0% fee).`,
        });
        await offersQuery.refresh();
        await inboxQuery.refresh();
      }
      setSelectedMints([]);
      setUsdcInput('');
      setNote('');
      setActiveTab('offers');
    } catch (error) {
      setFeedback({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Could not create swap offer.',
      });
    } finally {
      setCustomBusy(false);
    }
  };

  const handleAccept = async (offerHash: string) => {
    setFeedback(null);
    try {
      if (onCustomAcceptOffer !== undefined) {
        setCustomBusy(true);
        const settled = await onCustomAcceptOffer(offerHash);
        setFeedback({
          kind: 'success',
          message: `Atomic swap settled (${shortAddress(settled.txSignature)}).`,
        });
      } else {
        const result = await actions.acceptOffer(offerHash);
        onOfferAccepted?.(result);
        setFeedback({
          kind: 'success',
          message: `Atomic swap settled (${shortAddress(result.txSignature)}).`,
        });
        await offersQuery.refresh();
        await inboxQuery.refresh();
      }
    } catch (error) {
      setFeedback({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Could not accept swap offer.',
      });
    } finally {
      setCustomBusy(false);
    }
  };

  const handleCancel = async (offerHash: string) => {
    setFeedback(null);
    try {
      if (onCustomCancelOffer !== undefined) {
        setCustomBusy(true);
        const cancelled = await onCustomCancelOffer(offerHash);
        setFeedback({
          kind: 'success',
          message: `Offer cancelled on-chain (${shortAddress(cancelled.txSignature)}).`,
        });
      } else {
        const result = await actions.cancelOffer(offerHash);
        onOfferCancelled?.(result);
        setFeedback({
          kind: 'success',
          message: `Offer cancelled on-chain (${shortAddress(result.txSignature)}).`,
        });
        await offersQuery.refresh();
        await inboxQuery.refresh();
      }
    } catch (error) {
      setFeedback({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Could not cancel offer.',
      });
    } finally {
      setCustomBusy(false);
    }
  };

  const isBusy = actions.busy || customBusy;

  return (
    <section className="desk-widget" data-theme={theme} aria-label="Desk Swap Atomic Trade Panel">
      <header className="desk-header">
        <div className="desk-brand">
          <h3 className="desk-title">Atomic Card Swap</h3>
          <p className="desk-subtitle">{targetCard?.name ?? `Mint ${shortAddress(targetMint)}`}</p>
        </div>
        <div className="desk-row">
          <span className="desk-pill">0% Fee</span>
          {walletAddress ? (
            <span className="desk-pill desk-pill--muted desk-mono">
              {shortAddress(walletAddress)}
            </span>
          ) : onConnectWallet ? (
            <button type="button" className="desk-btn desk-btn--primary" onClick={onConnectWallet}>
              Connect Wallet
            </button>
          ) : (
            <span className="desk-pill desk-pill--muted">Read-only</span>
          )}
        </div>
      </header>

      <nav className="desk-tabs" role="tablist" aria-label="Swap sections">
        <button
          type="button"
          role="tab"
          className="desk-tab"
          aria-selected={activeTab === 'offers'}
          onClick={() => setActiveTab('offers')}
        >
          Offers ({offers.length})
        </button>
        <button
          type="button"
          role="tab"
          className="desk-tab"
          aria-selected={activeTab === 'compose'}
          onClick={() => setActiveTab('compose')}
        >
          Make Offer
        </button>
        <button
          type="button"
          role="tab"
          className="desk-tab"
          aria-selected={activeTab === 'inbox'}
          onClick={() => setActiveTab('inbox')}
        >
          Inbox ({inboxItems.length})
        </button>
      </nav>

      <div className="desk-body">
        {isBusy && (
          <div className="desk-alert desk-alert--info" role="status">
            {stageLabel(actions.stage)}
          </div>
        )}
        {feedback && (
          <div
            className={`desk-alert ${
              feedback.kind === 'success' ? 'desk-alert--success' : 'desk-alert--error'
            }`}
            role="alert"
          >
            {feedback.message}
          </div>
        )}

        {activeTab === 'offers' && (
          <>
            {offersQuery.loading && <p className="desk-muted">Loading open swap offers…</p>}
            {offersQuery.error && (
              <div className="desk-alert desk-alert--error">{offersQuery.error.message}</div>
            )}
            {!offersQuery.loading && offers.length === 0 && (
              <div className="desk-card">
                <p style={{ margin: 0, fontWeight: 600 }}>No open swap offers yet</p>
                <p className="desk-muted" style={{ margin: 0 }}>
                  Be the first to propose an atomic card-for-card or card + USDC trade for this
                  slab.
                </p>
                <div>
                  <button
                    type="button"
                    className="desk-btn desk-btn--primary"
                    onClick={() => setActiveTab('compose')}
                  >
                    Make a Swap Offer
                  </button>
                </div>
              </div>
            )}
            {offers.map((offer) => {
              const nftLegs = offer.give.filter((leg) => leg.type === 'nft');
              const usdcLeg = offer.give.find((leg) => leg.type === 'spl_token');
              const isMaker = walletAddress !== null && walletAddress === offer.maker;
              return (
                <article key={offer.offerHash} className="desk-card">
                  <div className="desk-row">
                    <span className="desk-mono">From {shortAddress(offer.maker)}</span>
                    <span className="desk-muted">Expires {formatExpiry(offer.expiry)}</span>
                  </div>
                  <div className="desk-diff">
                    <div>
                      <div className="desk-muted">Maker Gives</div>
                      {nftLegs.map((leg) => (
                        <div key={leg.asset.mint} className="desk-mono">
                          1×{' '}
                          {renderCardLabel(
                            leg.asset.mint,
                            inventoryByMint.get(leg.asset.mint)?.name ??
                              shortAddress(leg.asset.mint),
                          )}
                        </div>
                      ))}
                      {usdcLeg && (
                        <div style={{ fontWeight: 600 }}>
                          + {formatUsdcBaseUnits(usdcLeg.amount, usdcLeg.decimals)} USDC
                        </div>
                      )}
                    </div>
                    <div>
                      <div className="desk-muted">In Exchange For</div>
                      <div style={{ fontWeight: 600 }}>
                        1× {targetCard?.name ?? shortAddress(offer.get.asset.mint)}
                      </div>
                      <div className="desk-muted">Protocol fee: 0%</div>
                    </div>
                  </div>
                  {offer.presentation.note && (
                    <p className="desk-muted" style={{ margin: 0 }}>
                      Note: “{offer.presentation.note}”
                    </p>
                  )}
                  <div className="desk-row">
                    <span className="desk-muted">
                      {offer.presentation.marketplace
                        ? `via ${offer.presentation.marketplace}`
                        : 'Desk Protocol V1'}
                    </span>
                    {isMaker ? (
                      <button
                        type="button"
                        className="desk-btn desk-btn--danger"
                        disabled={isBusy}
                        onClick={() => void handleCancel(offer.offerHash)}
                      >
                        Cancel Offer
                      </button>
                    ) : walletAddress || onCustomAcceptOffer ? (
                      <button
                        type="button"
                        className="desk-btn desk-btn--primary"
                        disabled={isBusy}
                        onClick={() => void handleAccept(offer.offerHash)}
                      >
                        Accept Atomic Swap
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="desk-btn desk-btn--secondary"
                        onClick={onConnectWallet}
                        disabled={!onConnectWallet}
                      >
                        Connect Wallet to Accept
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </>
        )}

        {activeTab === 'compose' && (
          <>
            {!walletAddress && !onCustomCreateOffer ? (
              <div className="desk-card">
                <p style={{ margin: 0, fontWeight: 600 }}>
                  Connect your Solana wallet to compose an offer
                </p>
                <p className="desk-muted" style={{ margin: 0 }}>
                  Desk Swap is non-custodial. You approve exact token delegations and sign a 48-byte
                  canonical offer envelope directly with your wallet.
                </p>
                {onConnectWallet && (
                  <div>
                    <button
                      type="button"
                      className="desk-btn desk-btn--primary"
                      onClick={onConnectWallet}
                    >
                      Connect Wallet
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div>
                  <label className="desk-label">
                    1. Select vaulted cards to give ({selectedMints.length}/{maxGiveNfts})
                  </label>
                  {availableInventory.length > 0 ? (
                    <div className="desk-asset-grid">
                      {availableInventory
                        .filter((item) => item.mint !== targetMint)
                        .map((item) => {
                          const selected = selectedMints.includes(item.mint);
                          return (
                            <button
                              key={item.mint}
                              type="button"
                              className="desk-asset-option"
                              data-selected={selected}
                              onClick={() => toggleMint(item.mint)}
                            >
                              <span style={{ fontWeight: 600, fontSize: 13 }}>
                                {item.name ?? shortAddress(item.mint)}
                              </span>
                              <span className="desk-muted desk-mono">
                                {item.subtitle ?? shortAddress(item.mint)}
                              </span>
                            </button>
                          );
                        })}
                    </div>
                  ) : (
                    <div className="desk-row">
                      <input
                        type="text"
                        className="desk-input desk-mono"
                        placeholder="Paste allowlisted card mint address"
                        value={manualMint}
                        onChange={(event) => setManualMint(event.target.value)}
                      />
                      <button
                        type="button"
                        className="desk-btn desk-btn--secondary"
                        onClick={addManualMint}
                        disabled={selectedMints.length >= maxGiveNfts}
                      >
                        Add Mint
                      </button>
                    </div>
                  )}
                </div>

                <div className="desk-row" style={{ alignItems: 'flex-start' }}>
                  <div style={{ flex: 1, minWidth: 140 }}>
                    <label className="desk-label" htmlFor="desk-usdc-input">
                      2. Optional USDC sweetener
                    </label>
                    <input
                      id="desk-usdc-input"
                      type="text"
                      inputMode="decimal"
                      className="desk-input"
                      placeholder="0.00"
                      value={usdcInput}
                      onChange={(event) => setUsdcInput(event.target.value)}
                    />
                    {!usdcValidation.valid && (
                      <span style={{ color: 'var(--desk-danger)', fontSize: 11 }}>
                        {usdcValidation.message}
                      </span>
                    )}
                  </div>
                  <div style={{ width: 130 }}>
                    <label className="desk-label" htmlFor="desk-ttl-select">
                      Expiry
                    </label>
                    <select
                      id="desk-ttl-select"
                      className="desk-select"
                      value={ttlSeconds}
                      onChange={(event) => setTtlSeconds(Number(event.target.value))}
                    >
                      <option value={21_600}>6 hours</option>
                      <option value={86_400}>24 hours</option>
                      <option value={259_200}>72 hours</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label className="desk-label" htmlFor="desk-note-input">
                    3. Optional off-chain note ({note.length}/140)
                  </label>
                  <input
                    id="desk-note-input"
                    type="text"
                    maxLength={140}
                    className="desk-input"
                    placeholder="Plain text only (not part of the signed on-chain payload)"
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                  />
                </div>

                <div className="desk-diff" aria-label="Atomic swap summary">
                  <div>
                    <div className="desk-muted">You Give</div>
                    {selectedMints.length === 0 ? (
                      <div className="desk-muted">Select 1–{maxGiveNfts} cards</div>
                    ) : (
                      selectedMints.map((mint) => (
                        <div key={mint} className="desk-mono">
                          1× {inventoryByMint.get(mint)?.name ?? shortAddress(mint)}
                        </div>
                      ))
                    )}
                    {usdcInput.trim().length > 0 && usdcValidation.valid && (
                      <div style={{ fontWeight: 600 }}>+ {usdcInput.trim()} USDC</div>
                    )}
                  </div>
                  <div>
                    <div className="desk-muted">You Receive</div>
                    <div style={{ fontWeight: 600 }}>
                      1× {targetCard?.name ?? shortAddress(targetMint)}
                    </div>
                    <div className="desk-muted">Fee: 0% · All-or-nothing</div>
                  </div>
                </div>

                <button
                  type="button"
                  className="desk-btn desk-btn--primary"
                  disabled={isBusy || selectedMints.length === 0 || !usdcValidation.valid}
                  onClick={() => void handleCreateOffer()}
                >
                  {isBusy ? stageLabel(actions.stage) : 'Create Atomic Swap Offer'}
                </button>
              </div>
            )}
          </>
        )}

        {activeTab === 'inbox' && (
          <>
            {!walletAddress && initialInbox === undefined ? (
              <div className="desk-card">
                <p className="desk-muted" style={{ margin: 0 }}>
                  Connect your wallet to view your inbound and outbound swap offers.
                </p>
              </div>
            ) : inboxItems.length === 0 ? (
              <div className="desk-card">
                <p className="desk-muted" style={{ margin: 0 }}>
                  {client.hasApi() || initialInbox !== undefined
                    ? 'No active offers in your inbox.'
                    : 'Configure an API endpoint to index wallet inbox offers.'}
                </p>
              </div>
            ) : (
              inboxItems.map((item) => (
                <article key={item.offerHash} className="desk-card">
                  <div className="desk-row">
                    <span className="desk-pill desk-pill--muted">
                      {item.direction === 'inbound' ? 'Inbound' : 'Outbound'} · {item.status}
                    </span>
                    <span className="desk-muted">Expires {formatExpiry(item.expiry)}</span>
                  </div>
                  <div className="desk-mono">
                    Target:{' '}
                    {renderCardLabel(
                      item.get.asset.mint,
                      inventoryByMint.get(item.get.asset.mint)?.name ??
                        shortAddress(item.get.asset.mint),
                    )}{' '}
                    · Hash {shortAddress(item.offerHash)}
                  </div>
                  <div className="desk-row">
                    {item.direction === 'outbound' && item.status === 'open' && (
                      <button
                        type="button"
                        className="desk-btn desk-btn--danger"
                        disabled={isBusy}
                        onClick={() => void handleCancel(item.offerHash)}
                      >
                        Cancel On-Chain
                      </button>
                    )}
                    {item.direction === 'inbound' && item.status === 'open' && (
                      <button
                        type="button"
                        className="desk-btn desk-btn--primary"
                        disabled={isBusy}
                        onClick={() => void handleAccept(item.offerHash)}
                      >
                        Accept Swap
                      </button>
                    )}
                  </div>
                </article>
              ))
            )}
          </>
        )}
      </div>

      <footer className="desk-footer">
        <span>{ATOMIC_SETTLEMENT_COPY}</span>
        <span>
          Only allowlisted vaulted collections are supported. Non-custodial — never custodies,
          ships, grades, or redeems physical cards.
        </span>
      </footer>
    </section>
  );
}
