import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { SolanaAddressSchema } from '@desk/domain';
import { useEffect, useMemo, useState } from 'react';
import { z } from 'zod';

import { Badge } from '../../src/components/ui/Badge';
import { Button } from '../../src/components/ui/Button';
import { Card } from '../../src/components/ui/Card';
import { PaginationControls } from '../../src/components/ui/PaginationControls';
import { OfferComposer } from '../../src/features/compose/OfferComposer';
import { CancelReviewPanel } from '../../src/features/inbox/CancelReviewPanel';
import { InboxPanel } from '../../src/features/inbox/InboxPanel';
import { MyAssetsPanel } from '../../src/features/my-assets/MyAssetsPanel';
import {
  prepareAtomicFillReview,
  type PreparedAtomicFillReview,
} from '../../src/features/offers/fill-review';
import {
  presentOffer,
  rankReviewableOffers,
  verifyOfferForReview,
  type OfferPresentation,
} from '../../src/features/offers/offer-review';
import {
  formatTokenBaseUnits,
  getOffer,
  getProtocolConfig,
  type InboxItem,
  type OfferListItem,
} from '../../src/lib/api';
import { openOffersQueryOptions, uniquePageItems } from '../../src/lib/paginated-queries';
import { ReviewedWorkflowControls } from '../../src/features/workflows/ReviewedWorkflowControls';
import { ReviewedLifecyclePublicationControl } from '../../src/features/workflows/ReviewedLifecyclePublicationControl';
import { ReviewedMessagePromptRecovery } from '../../src/features/workflows/ReviewedMessagePromptRecovery';
import { ReviewedTransactionWorkflowRecovery } from '../../src/features/workflows/ReviewedTransactionWorkflowRecovery';
import type { ReviewedWorkflowView } from '../../src/features/workflows/reviewed-workflow';

const ContextResponseSchema = z.object({
  context: z
    .object({
      tabId: z.number().int().nonnegative(),
      marketplace: z.enum(['collector_crypt', 'phygitals']),
      canonicalUrl: z.string().url(),
      mint: z.string(),
      routeKey: z.string(),
      standardHint: z.string(),
      detectedAt: z.string(),
      economicActionsEnabled: z.boolean(),
      disabledReason: z.string(),
    })
    .passthrough()
    .nullable(),
});

const OwnershipResponseSchema = z
  .object({
    owned: z.boolean(),
    reasonCode: z.string(),
    checkedSlot: z.string().nullable(),
  })
  .strict();

type TabName = 'This NFT' | 'Inbox' | 'My assets';
type OwnershipResponse = z.infer<typeof OwnershipResponseSchema>;

function short(value: string): string {
  return value.length > 16 ? `${value.slice(0, 7)}…${value.slice(-7)}` : value;
}

function offerLabel(offer: OfferListItem): string {
  return offer.give
    .map((leg) => {
      if (leg.type === 'nft') return short(leg.asset.mint);
      const display =
        leg.decimals <= 12 ? `${formatTokenBaseUnits(leg.amount, leg.decimals)} USDC · ` : '';
      return `${display}${leg.amount} base units`;
    })
    .join(' + ');
}

function formatExpiry(expiry: string): string {
  const seconds = BigInt(expiry);
  const milliseconds = seconds * 1_000n;
  if (milliseconds < -8_640_000_000_000_000n || milliseconds > 8_640_000_000_000_000n) {
    return `${expiry} Unix seconds`;
  }
  return new Date(Number(milliseconds)).toLocaleString();
}

function TrustCopy() {
  return (
    <Card className="space-y-2 text-xs leading-relaxed text-slate-400">
      <p className="font-semibold text-slate-200">
        Atomic settlement: all assets swap together or not at all.
      </p>
      <p>Oracle values are estimates only; they are not a guarantee of fair value.</p>
      <p>Only allowlisted classic SPL NFTs are supported, by direct mint or verified collection.</p>
      <p>This extension does not custody, ship, grade, or redeem physical cards.</p>
      <p>Independent extension. Not affiliated with Collector Crypt or Phygitals.</p>
    </Card>
  );
}

function OfferRow({
  offer,
  presentation,
  isBest,
  activeAddress,
  ownership,
  ownershipPending,
  onReview,
}: {
  offer: OfferListItem;
  presentation: OfferPresentation;
  isBest: boolean;
  activeAddress: string | null;
  ownership: OwnershipResponse | undefined;
  ownershipPending: boolean;
  onReview(): void;
}) {
  return (
    <Card className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-[11px] uppercase tracking-[0.15em] text-slate-500">
            {isBest ? 'Freshest valid offer' : 'Offer'}
          </p>
          <p className="mt-1 text-sm font-semibold text-slate-100">{offerLabel(offer)}</p>
        </div>
        <Badge tone={presentation.lifecycle === 'open' ? 'good' : 'warn'}>
          {presentation.lifecycle}
        </Badge>
      </div>
      <div className="space-y-1 text-xs text-slate-400">
        <div className="flex items-center justify-between gap-3">
          <span>Maker {short(offer.maker)}</span>
          <span>Estimate —</span>
        </div>
        <p>Expires {formatExpiry(offer.expiry)}</p>
        <p className="leading-relaxed text-slate-500">{presentation.reason}</p>
      </div>
      {activeAddress ? (
        <Button
          className="w-full"
          variant="secondary"
          disabled={!presentation.canReview || ownershipPending || ownership?.owned !== true}
          onClick={onReview}
        >
          {ownershipPending
            ? 'Checking current owner…'
            : ownership?.owned === true
              ? 'Review exact offer'
              : 'Only the current owner can accept'}
        </Button>
      ) : null}
    </Card>
  );
}

function EmptySection({ children }: { children: string }) {
  return (
    <Card className="py-8 text-center text-sm leading-relaxed text-slate-400">{children}</Card>
  );
}

function PublicWalletLookup({
  value,
  onChange,
  valid,
}: {
  value: string;
  onChange(value: string): void;
  valid: boolean;
}) {
  return (
    <Card className="space-y-2">
      <label className="block text-xs font-semibold text-slate-200">
        Read-only public wallet
        <input
          value={value}
          maxLength={64}
          spellCheck={false}
          placeholder="Paste a Solana address"
          onChange={(event) => onChange(event.target.value.trim())}
          className="mt-2 w-full rounded-xl border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-cyan-300/50"
        />
      </label>
      <p className="text-[11px] leading-relaxed text-slate-500">
        Public inbox and asset projections require no wallet connection. This address grants no
        signing, cancellation, preference, or ownership authority.
      </p>
      {value && !valid ? (
        <p className="text-xs text-red-200">Enter one valid Solana address.</p>
      ) : null}
    </Card>
  );
}

export function App() {
  const [activeTab, setActiveTab] = useState<TabName>('This NFT');
  const [contextVersion, setContextVersion] = useState(0);
  // No production path can establish signing authority until a trusted,
  // extension-controlled wallet origin is implemented.
  const [activeAddress] = useState<string | null>(null);
  const [showComposer, setShowComposer] = useState(false);
  const [cancelItem, setCancelItem] = useState<InboxItem | null>(null);
  const [selectedOfferHash, setSelectedOfferHash] = useState<string | null>(null);
  const [acceptBusy, setAcceptBusy] = useState(false);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [preparedFill, setPreparedFill] = useState<PreparedAtomicFillReview | null>(null);
  const [acceptWorkflowView, setAcceptWorkflowView] = useState<ReviewedWorkflowView | null>(null);
  const [publicWalletInput, setPublicWalletInput] = useState('');
  const [nowUnix, setNowUnix] = useState(() => BigInt(Math.floor(Date.now() / 1_000)));
  const parsedPublicWallet = useMemo(
    () => SolanaAddressSchema.safeParse(publicWalletInput),
    [publicWalletInput],
  );
  const publicWalletAddress =
    publicWalletInput.length > 0 && parsedPublicWallet.success
      ? parsedPublicWallet.data
      : activeAddress;

  const contextQuery = useQuery({
    // A tab or navigation signal selects a new cache entry immediately. This
    // prevents the previous tab's public asset context from remaining visible
    // while the background resolves the new active tab.
    queryKey: ['active-tab-context', contextVersion],
    queryFn: async () =>
      ContextResponseSchema.parse(
        await chrome.runtime.sendMessage({ type: 'GET_ACTIVE_TAB_CONTEXT' }),
      ).context,
    refetchInterval: 5_000,
  });
  const context = contextQuery.data;
  const offersQuery = useInfiniteQuery(openOffersQueryOptions(context?.mint));
  const protocolConfigQuery = useQuery({
    queryKey: ['protocol-config'],
    queryFn: ({ signal }) => getProtocolConfig(signal),
    staleTime: 30_000,
  });
  const ownershipQuery = useQuery({
    queryKey: ['active-owner', context?.mint, activeAddress],
    queryFn: async () =>
      OwnershipResponseSchema.parse(
        await chrome.runtime.sendMessage({
          type: 'CHECK_ACTIVE_WALLET_OWNERSHIP',
          address: activeAddress,
        }),
      ),
    enabled: Boolean(context?.mint && activeAddress),
    refetchInterval: 15_000,
    retry: 1,
  });
  const reviewQuery = useQuery({
    queryKey: ['verified-offer-review', selectedOfferHash, context?.tabId, context?.mint],
    queryFn: async ({ signal }) => {
      const [detail, config] = await Promise.all([
        getOffer(selectedOfferHash!, signal),
        getProtocolConfig(signal),
      ]);
      return verifyOfferForReview({
        detail,
        config,
        expectedMint: context!.mint,
        nowUnix: BigInt(Math.floor(Date.now() / 1_000)),
      });
    },
    enabled: Boolean(selectedOfferHash && context?.mint),
    retry: false,
  });

  const loadedOffers = useMemo(
    () => uniquePageItems(offersQuery.data?.pages, (offer) => offer.offerHash),
    [offersQuery.data?.pages],
  );
  const rankedOffers = useMemo(
    () => rankReviewableOffers(loadedOffers, context?.mint ?? '', nowUnix),
    [context?.mint, nowUnix, loadedOffers],
  );
  const bestOfferHash = rankedOffers[0]?.offerHash;

  useEffect(() => {
    const timer = setInterval(() => setNowUnix(BigInt(Math.floor(Date.now() / 1_000))), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    setSelectedOfferHash(null);
    setShowComposer(false);
    setCancelItem(null);
    setPreparedFill(null);
    setAcceptWorkflowView(null);
    setAcceptError(null);
  }, [context?.mint, context?.routeKey, context?.tabId]);

  useEffect(() => {
    setPreparedFill(null);
    setAcceptWorkflowView(null);
    setAcceptError(null);
  }, [selectedOfferHash]);

  useEffect(() => {
    const refresh = () => setContextVersion((version) => version + 1);
    chrome.tabs.onActivated.addListener(refresh);
    chrome.tabs.onUpdated.addListener(refresh);
    return () => {
      chrome.tabs.onActivated.removeListener(refresh);
      chrome.tabs.onUpdated.removeListener(refresh);
    };
  }, []);

  const walletChooser = (
    <Card className="space-y-3">
      <div>
        <p className="text-sm font-semibold text-slate-100">Owner actions</p>
        <p className="mt-1 text-xs leading-relaxed text-slate-400">
          This build rejects wallet providers reached through the host page: that transport can
          substitute a different Phantom payload. A trusted extension-controlled signer transport is
          required before wallet discovery or signing can activate.
        </p>
      </div>
      <Button className="w-full" variant="secondary" disabled>
        Wallet connection safety-gated
      </Button>
      <p className="text-[11px] leading-relaxed text-slate-500">
        Reviewed workflow contracts remain inspectable, but wallet prompts and economic actions are
        hard-disabled until the trusted transport gate is complete.
      </p>
    </Card>
  );

  const review = reviewQuery.data;

  const prepareAccept = async (): Promise<void> => {
    const config = protocolConfigQuery.data;
    const rpcUrl = import.meta.env.WXT_PUBLIC_SOLANA_RPC_HTTP;
    const cluster = import.meta.env.WXT_PUBLIC_SOLANA_CLUSTER;
    if (
      !review ||
      !config ||
      !context ||
      !activeAddress ||
      !rpcUrl ||
      (cluster !== 'localnet' && cluster !== 'devnet')
    ) {
      setAcceptError('Verified offer, wallet, protocol config, or Solana RPC is unavailable.');
      return;
    }
    setAcceptBusy(true);
    setAcceptError(null);
    setPreparedFill(null);
    try {
      const prepared = await prepareAtomicFillReview({
        verified: review,
        config,
        wallet: {
          tabId: context.tabId,
          origin: new URL(context.routeKey).origin,
          routeKey: context.routeKey,
          targetMint: context.mint,
          address: activeAddress,
          chain: cluster === 'localnet' ? 'solana:localnet' : 'solana:devnet',
        },
        rpcUrl,
        // Native P0 runs measured <=193,140 CU for the packet-safe N=2 path;
        // the maximum budget avoids an unmeasured client-side bottleneck while
        // exact simulation remains mandatory before any wallet prompt.
        computeUnitLimit: 1_400_000,
        computeUnitPriceMicroLamports: 0n,
      });
      setPreparedFill(prepared);
    } catch (cause) {
      setAcceptError(
        cause instanceof Error ? cause.message : 'Atomic fill preparation failed closed.',
      );
    } finally {
      setAcceptBusy(false);
    }
  };

  return (
    <main className="min-h-screen bg-[#071018] px-4 pb-8 pt-5 text-slate-100">
      <header className="mb-5 flex items-start justify-between gap-4">
        <div>
          <p className="text-[10px] font-semibold uppercase tracking-[0.24em] text-cyan-300">
            Solana collectible swaps
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-[-0.04em]">Desk Swap</h1>
        </div>
        <Badge tone={activeAddress ? 'good' : 'neutral'}>
          {activeAddress ? short(activeAddress) : 'Read only'}
        </Badge>
      </header>

      <nav className="mb-5 grid grid-cols-3 rounded-xl border border-white/8 bg-black/20 p-1">
        {(['This NFT', 'Inbox', 'My assets'] as TabName[]).map((tab) => (
          <button
            key={tab}
            type="button"
            onClick={() => setActiveTab(tab)}
            className={`rounded-lg px-2 py-2 text-xs font-semibold transition ${
              activeTab === tab ? 'bg-white/10 text-white' : 'text-slate-500 hover:text-slate-300'
            }`}
          >
            {tab}
          </button>
        ))}
      </nav>

      <div className="mb-4">
        <ReviewedMessagePromptRecovery
          contextKey={`${contextVersion}:${context?.tabId ?? 'none'}:${context?.routeKey ?? ''}`}
        />
      </div>
      <div className="mb-4">
        <ReviewedTransactionWorkflowRecovery
          contextKey={`${contextVersion}:${context?.tabId ?? 'none'}:${context?.routeKey ?? ''}`}
        />
      </div>

      {activeTab === 'This NFT' ? (
        <section className="space-y-4">
          {contextQuery.isLoading ? <EmptySection>Resolving this asset…</EmptySection> : null}
          {contextQuery.isError ? (
            <EmptySection>The extension could not read the active tab context.</EmptySection>
          ) : null}
          {!contextQuery.isLoading && !context ? (
            <EmptySection>
              Unsupported or unresolved asset. No economic action is available on this page.
            </EmptySection>
          ) : null}
          {context ? (
            <>
              <Card className="overflow-hidden bg-[radial-gradient(circle_at_top_right,rgba(34,211,238,0.12),transparent_50%),rgba(255,255,255,0.045)]">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-[11px] uppercase tracking-[0.15em] text-slate-500">
                      {context.marketplace.replace('_', ' ')} asset
                    </p>
                    <p className="mt-2 break-all font-mono text-xs text-slate-100">
                      {context.mint}
                    </p>
                  </div>
                  <Badge tone="warn">{context.standardHint}</Badge>
                </div>
                <div className="mt-4 rounded-xl border border-amber-300/12 bg-amber-300/6 p-3 text-xs leading-relaxed text-amber-100/85">
                  Creating and submitting transactions is disabled:{' '}
                  {context.disabledReason.replaceAll('_', ' ').toLowerCase()}.
                </div>
                <Button
                  className="mt-4 w-full"
                  variant="secondary"
                  disabled={!activeAddress || context.standardHint !== 'classic_nft'}
                  onClick={() => setShowComposer((visible) => !visible)}
                >
                  {showComposer ? 'Close offer composer' : 'Make Offer'}
                </Button>
              </Card>

              {walletChooser}

              {showComposer && activeAddress ? (
                <OfferComposer
                  context={context}
                  maker={activeAddress}
                  onClose={() => setShowComposer(false)}
                />
              ) : null}

              {activeAddress ? (
                <Card className="space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-slate-400">Connected owner check</span>
                    <Badge tone={ownershipQuery.data?.owned ? 'good' : 'warn'}>
                      {ownershipQuery.isPending
                        ? 'checking'
                        : ownershipQuery.data?.owned
                          ? 'current owner'
                          : 'not owner'}
                    </Badge>
                  </div>
                  <p className="break-all font-mono text-slate-300">{activeAddress}</p>
                  {ownershipQuery.data?.checkedSlot ? (
                    <p className="text-slate-500">
                      RPC checked at slot {ownershipQuery.data.checkedSlot}.
                    </p>
                  ) : null}
                  {ownershipQuery.isError ? (
                    <p className="text-red-200">
                      Ownership RPC is unavailable; Accept stays disabled.
                    </p>
                  ) : null}
                </Card>
              ) : null}

              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold">Open offers</h2>
                  <p className="mt-0.5 text-xs text-slate-500">Exact mint only</p>
                </div>
                <Badge>{rankedOffers.length} reviewable</Badge>
              </div>
              {rankedOffers.length > 0 ? (
                <p className="text-xs leading-relaxed text-slate-500">
                  No reliable advisory values are available. The highlighted offer is freshest, not
                  necessarily most valuable.
                </p>
              ) : null}
              {offersQuery.isLoading ? (
                <EmptySection>Loading offers without a wallet…</EmptySection>
              ) : null}
              {offersQuery.isError && !offersQuery.data ? (
                <EmptySection>
                  Offers are temporarily unavailable. The page asset remains read only.
                </EmptySection>
              ) : null}
              {offersQuery.data && loadedOffers.length === 0 ? (
                <EmptySection>No open offers for this exact mint.</EmptySection>
              ) : null}
              {loadedOffers.length > 0 && rankedOffers.length === 0 ? (
                <EmptySection>
                  No currently valid, unexpired exact-mint offer is reviewable in the loaded offers.
                </EmptySection>
              ) : null}
              {rankedOffers.map((offer) => (
                <OfferRow
                  key={offer.offerHash}
                  offer={offer}
                  presentation={presentOffer(offer, context.mint, nowUnix)}
                  isBest={offer.offerHash === bestOfferHash}
                  activeAddress={activeAddress}
                  ownership={ownershipQuery.data}
                  ownershipPending={ownershipQuery.isPending}
                  onReview={() => setSelectedOfferHash(offer.offerHash)}
                />
              ))}
              {offersQuery.data ? (
                <PaginationControls
                  count={loadedOffers.length}
                  label="offers"
                  query={offersQuery}
                />
              ) : null}

              {selectedOfferHash ? (
                <Card className="space-y-4 border-cyan-300/20">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-[11px] uppercase tracking-[0.15em] text-cyan-300">
                        Exact economic review
                      </p>
                      <p className="mt-1 font-mono text-xs text-slate-400">
                        {short(selectedOfferHash)}
                      </p>
                    </div>
                    {review ? <Badge tone="good">signature verified</Badge> : null}
                  </div>
                  {reviewQuery.isLoading ? (
                    <p className="text-sm text-slate-400">Verifying signed offer bytes…</p>
                  ) : null}
                  {reviewQuery.isError ? (
                    <div className="rounded-xl border border-red-300/15 bg-red-300/8 p-3 text-xs leading-relaxed text-red-100">
                      Review failed closed. Canonical bytes, hash, domain, presentation, or maker
                      signature did not verify.
                    </div>
                  ) : null}
                  {review ? (
                    <div className="space-y-3 text-xs">
                      <div>
                        <p className="text-slate-500">You give</p>
                        <p className="mt-1 break-all font-mono text-slate-200">
                          1 NFT · {review.canonical.get[0].mint}
                        </p>
                      </div>
                      <div>
                        <p className="text-slate-500">You receive</p>
                        <ul className="mt-1 space-y-1 text-slate-200">
                          {review.canonical.give.map((leg) => (
                            <li key={`${leg.type}:${leg.mint}`} className="break-all font-mono">
                              {leg.type === 'nft'
                                ? `1 NFT · ${leg.mint}`
                                : `${leg.amountBaseUnits} USDC base units · ${leg.mint}`}
                            </li>
                          ))}
                        </ul>
                      </div>
                      <div className="grid grid-cols-2 gap-2 rounded-xl bg-black/20 p-3 text-slate-400">
                        <span>Protocol fee</span>
                        <span className="text-right text-slate-100">0</span>
                        <span>Expiry</span>
                        <span className="text-right text-slate-100">
                          {formatExpiry(review.canonical.expiryUnix)}
                        </span>
                        <span>Settlement</span>
                        <span className="text-right text-slate-100">One atomic transaction</span>
                      </div>
                      {review.detail.presentation.note ? (
                        <div className="rounded-xl border border-white/8 p-3 leading-relaxed text-slate-400">
                          <p>{review.detail.presentation.note}</p>
                          <p className="mt-2 text-[11px] text-slate-500">
                            Offchain note — not included in the maker signature.
                          </p>
                        </div>
                      ) : null}
                      <div className="rounded-xl border border-cyan-300/12 bg-cyan-300/6 p-3 leading-relaxed text-cyan-100/85">
                        Preparation re-reads owner, sources, delegates, balances, metadata,
                        allowlists, nonce, receipts, chain clock, frozen ALT and destinations at
                        finalized commitment. API fields alone never authorize settlement.
                      </div>
                      {acceptError ? (
                        <div className="rounded-xl border border-red-300/15 bg-red-300/8 p-3 leading-relaxed text-red-100">
                          {acceptError}
                        </div>
                      ) : null}
                      <Button
                        className="w-full"
                        variant="secondary"
                        disabled={
                          acceptBusy ||
                          ownershipQuery.data?.owned !== true ||
                          protocolConfigQuery.isLoading
                        }
                        onClick={() => void prepareAccept()}
                      >
                        {acceptBusy
                          ? 'Building exact finalized review…'
                          : 'Prepare atomic simulation review'}
                      </Button>
                      {preparedFill ? (
                        <div className="space-y-3 rounded-xl border border-emerald-300/15 bg-emerald-300/6 p-3 text-emerald-50">
                          <div className="flex items-center justify-between gap-3">
                            <p className="font-semibold">Exact v0 transaction prepared</p>
                            <Badge tone="good">{preparedFill.wireSize} bytes</Badge>
                          </div>
                          <p>
                            Finalized source review slot {preparedFill.chainState.checkedSlot}; one
                            frozen lookup table; one accepting signer; protocol fee 0. Network fee
                            and any ATA rent remain unknown until mandatory simulation.
                          </p>
                          <p className="font-semibold">
                            Atomic settlement: every displayed asset transfers together or the
                            entire transaction fails.
                          </p>
                          <ReviewedWorkflowControls
                            workflowId={`accept:${selectedOfferHash}:${preparedFill.reviewedTransaction.review.recentBlockhash}`}
                            reviewedTransaction={preparedFill.reviewedTransaction}
                            lastValidBlockHeight={preparedFill.lastValidBlockHeight}
                            economicActionsEnabled={context.economicActionsEnabled}
                            onViewChange={setAcceptWorkflowView}
                          />
                          {acceptWorkflowView?.orchestration.phase === 'finalized' &&
                          acceptWorkflowView.orchestration.signature &&
                          activeAddress ? (
                            <ReviewedLifecyclePublicationControl
                              action="offer_attempt"
                              outcome="submitted"
                              errorCode={null}
                              wallet={{
                                tabId: preparedFill.reviewedTransaction.tabId,
                                origin: preparedFill.reviewedTransaction.origin,
                                routeKey: preparedFill.reviewedTransaction.routeKey,
                                targetMint: preparedFill.reviewedTransaction.targetMint,
                                address: activeAddress,
                                chain: preparedFill.reviewedTransaction.chain,
                              }}
                              programId={preparedFill.reviewedTransaction.review.programId}
                              expectedClusterGenesisHash={
                                preparedFill.reviewedTransaction.review.expectedClusterGenesisHash
                              }
                              canonicalOfferBase64={review.detail.canonicalBytesBase64}
                              offerHash={review.detail.offerHash}
                              workflowId={`accept:${selectedOfferHash}:${preparedFill.reviewedTransaction.review.recentBlockhash}`}
                              txSignature={acceptWorkflowView.orchestration.signature}
                              economicActionsEnabled={context.economicActionsEnabled}
                            />
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  <Button
                    className="w-full"
                    variant="ghost"
                    onClick={() => setSelectedOfferHash(null)}
                  >
                    Back to offers
                  </Button>
                </Card>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}

      {activeTab === 'Inbox' ? (
        <section className="space-y-4">
          <PublicWalletLookup
            value={publicWalletInput}
            onChange={setPublicWalletInput}
            valid={publicWalletInput.length === 0 || parsedPublicWallet.success}
          />
          {cancelItem && activeAddress ? (
            <CancelReviewPanel
              item={cancelItem}
              address={activeAddress}
              context={context ?? null}
              onClose={() => setCancelItem(null)}
            />
          ) : (
            <InboxPanel
              address={publicWalletAddress}
              economicActionsEnabled={context?.economicActionsEnabled ?? false}
              {...(activeAddress === null || publicWalletAddress !== activeAddress
                ? {}
                : { onReviewCancel: setCancelItem })}
            />
          )}
        </section>
      ) : null}

      {activeTab === 'My assets' ? (
        <section className="space-y-4">
          <PublicWalletLookup
            value={publicWalletInput}
            onChange={setPublicWalletInput}
            valid={publicWalletInput.length === 0 || parsedPublicWallet.success}
          />
          <MyAssetsPanel
            address={publicWalletAddress}
            economicActionsEnabled={context?.economicActionsEnabled ?? false}
            walletChooser={walletChooser}
          />
        </section>
      ) : null}

      <div className="mt-6">
        <TrustCopy />
      </div>
    </main>
  );
}
