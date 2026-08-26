import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';

import { Badge } from '../../components/ui/Badge';
import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';
import { ReviewedWorkflowControls } from '../workflows/ReviewedWorkflowControls';
import {
  getProtocolConfig,
  listAllowlistedAssets,
  type ProtocolConfigResponse,
  type WalletAsset,
} from '../../lib/api';
import { expiryFromTtl, parseOptionalTokenAmount, retainWithinCodePointLimit } from './amount';
import {
  loadFinalizedComposerState,
  loadFinalizedConfiguredUsdcDecimals,
} from './finalized-preflight';
import {
  P0_EVIDENCED_MAX_GIVE_NFTS,
  prepareOfferDraft,
  randomSaltHex,
  type PreparedOfferDraft,
} from './offer-draft';
import {
  prepareMakerWorkflowReview,
  type PreparedMakerWorkflowReview,
} from './maker-workflow-review';

const CLASSIC_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TTL_OPTIONS = [1, 6, 24, 72, 168] as const;

export type ComposerPageContext = Readonly<{
  tabId: number;
  marketplace: 'collector_crypt' | 'phygitals';
  canonicalUrl: string;
  mint: string;
  routeKey: string;
  standardHint: string;
  economicActionsEnabled: boolean;
}>;

function short(value: string): string {
  return value.length > 18 ? `${value.slice(0, 8)}…${value.slice(-8)}` : value;
}

function assetName(asset: WalletAsset): string {
  const metadata = asset.metadataJson;
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const name = (metadata as Record<string, unknown>).name;
    if (typeof name === 'string' && name.trim()) return name.trim().slice(0, 100);
  }
  return short(asset.mint);
}

function assertNote(note: string): string | undefined {
  const trimmed = note.trim();
  if (!trimmed) return undefined;
  if (Array.from(trimmed).length > 140 || /[<>]/.test(trimmed)) {
    throw new Error('Note must be plain text no longer than 140 characters.');
  }
  for (const character of trimmed) {
    const code = character.codePointAt(0)!;
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
      throw new Error('Note contains an unsupported control character.');
    }
  }
  return trimmed;
}

function allowlistLabel(kind: number): string {
  return kind === 1 ? 'direct mint' : 'verified collection';
}

function PreparedConfirmation({
  prepared,
  config,
  note,
  economicActionsEnabled,
  makerWorkflows,
}: {
  prepared: PreparedOfferDraft;
  config: ProtocolConfigResponse;
  note?: string;
  economicActionsEnabled: boolean;
  makerWorkflows: PreparedMakerWorkflowReview;
}) {
  return (
    <Card className="space-y-4 border-cyan-300/20">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-[11px] uppercase tracking-[0.15em] text-cyan-300">
            Exact maker confirmation
          </p>
          <p className="mt-1 text-sm font-semibold">Review before any wallet prompt</p>
        </div>
        <Badge tone="good">canonical</Badge>
      </div>
      <div className="space-y-3 text-xs">
        <div>
          <p className="text-slate-500">You request</p>
          <p className="mt-1 break-all font-mono text-slate-200">
            1 NFT · {prepared.canonical.get[0].mint}
          </p>
        </div>
        <div>
          <p className="text-slate-500">You irrevocably offer if accepted</p>
          <ul className="mt-1 space-y-1 text-slate-200">
            {prepared.canonical.give.map((leg) => (
              <li key={`${leg.type}:${leg.mint}`} className="break-all font-mono">
                {leg.type === 'nft'
                  ? `1 NFT · ${leg.mint}`
                  : `${leg.amountBaseUnits} Test USDC base units · ${leg.mint}`}
              </li>
            ))}
          </ul>
        </div>
        <div className="grid grid-cols-2 gap-2 rounded-xl bg-black/20 p-3 text-slate-400">
          <span>Protocol fee</span>
          <span className="text-right text-slate-100">0</span>
          <span>Network fee / ATA rent</span>
          <span className="text-right text-slate-100">simulation required</span>
          <span>Expiry</span>
          <span className="text-right text-slate-100">
            {new Date(Number(BigInt(prepared.canonical.expiryUnix) * 1_000n)).toLocaleString()}
          </span>
          <span>Approval instructions</span>
          <span className="text-right text-slate-100">
            {prepared.reviewedCreate.instructions.length}
          </span>
          <span>Frozen ALT addresses</span>
          <span className="text-right text-slate-100">
            {prepared.lookupTableLifecycle.plan.addresses.length > 0
              ? `${prepared.lookupTablePlan.addresses.length} addresses`
              : 'invalid'}
          </span>
        </div>
        <div className="space-y-1 rounded-xl border border-white/8 p-3">
          <p className="text-slate-500">Offer hash (SHA-256 canonical id)</p>
          <p className="break-all font-mono text-slate-200">{prepared.offerHashHex}</p>
          <p className="pt-2 text-slate-500">Signed domain</p>
          <p className="break-all font-mono text-slate-300">
            genesis {prepared.canonical.clusterGenesisHash}
          </p>
          <p className="break-all font-mono text-slate-300">program {config.programId}</p>
          <p className="break-all font-mono text-slate-300">
            frozen ALT {prepared.lookupTableSnapshot.address}
          </p>
        </div>
        {prepared.giveNfts.map((nft) => (
          <div key={nft.mint} className="rounded-xl border border-white/8 p-3 text-slate-400">
            <p className="break-all font-mono text-slate-200">{nft.mint}</p>
            <p className="mt-1 break-all font-mono">source {nft.source}</p>
            <p className="mt-1">
              Finalized allowlist: {allowlistLabel(nft.allowlist.kind)} · slot-derived
            </p>
          </div>
        ))}
        {note ? (
          <div className="rounded-xl border border-amber-300/15 bg-amber-300/6 p-3 text-amber-100/85">
            <p>{note}</p>
            <p className="mt-2 text-[11px]">Offchain note — intentionally not maker-signed.</p>
          </div>
        ) : null}
        <div className="rounded-xl border border-cyan-300/15 bg-cyan-300/6 p-3 leading-relaxed text-cyan-100/85">
          Creating this offer requires finalized ALT create/extend/freeze, exact narrow token
          approvals, a canonical offer signature, and idempotent publication. Assets remain in your
          wallet but delegated sources can settle atomically while you are offline.
        </div>
      </div>
      <Button className="w-full" disabled>
        Trusted signer required before any wallet prompt
      </Button>
      <div className="space-y-3">
        <p className="rounded-xl border border-amber-300/15 bg-amber-300/6 p-3 text-xs leading-relaxed text-amber-100/85">
          This is a read-only preparation/recovery view, not a complete create flow. Every later ALT
          extend/freeze step requires the previous step to finalize onchain, a fresh finalized
          reconciliation, new transaction bytes, and a new explicit review.
        </p>
        <div>
          <p className="mb-2 text-xs font-semibold text-slate-200">
            ALT create · step 1 of {makerWorkflows.firstAltStep.totalSteps} ·{' '}
            {makerWorkflows.firstAltStep.wireSize} bytes
          </p>
          <ReviewedWorkflowControls
            workflowId={`alt:${prepared.offerHashHex.slice(0, 32)}:0:${makerWorkflows.firstAltStep.reviewedTransaction.review.recentBlockhash}`}
            reviewedTransaction={makerWorkflows.firstAltStep.reviewedTransaction}
            lastValidBlockHeight={makerWorkflows.lastValidBlockHeight}
            economicActionsEnabled={economicActionsEnabled}
            altLifecycleState={makerWorkflows.firstAltStep.lifecycleState}
          />
        </div>
        <div>
          <p className="mb-2 text-xs font-semibold text-slate-200">
            Exact narrow approvals · {makerWorkflows.createPrep.wireSize} bytes
          </p>
          <ReviewedWorkflowControls
            workflowId={`create:${prepared.offerHashHex}:${makerWorkflows.createPrep.reviewedTransaction.review.recentBlockhash}`}
            reviewedTransaction={makerWorkflows.createPrep.reviewedTransaction}
            lastValidBlockHeight={makerWorkflows.lastValidBlockHeight}
            economicActionsEnabled={economicActionsEnabled}
          />
        </div>
      </div>
    </Card>
  );
}

export function OfferComposer({
  context,
  maker,
  onClose,
}: {
  context: ComposerPageContext;
  maker: string;
  onClose(): void;
}) {
  const [selectedMints, setSelectedMints] = useState<string[]>([]);
  const [usdc, setUsdc] = useState('');
  const [ttlHours, setTtlHours] = useState('24');
  const [note, setNote] = useState('');
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<PreparedOfferDraft | null>(null);
  const [makerWorkflows, setMakerWorkflows] = useState<PreparedMakerWorkflowReview | null>(null);
  const [preparedNote, setPreparedNote] = useState<string | undefined>();
  const configQuery = useQuery({
    queryKey: ['protocol-config'],
    queryFn: ({ signal }) => getProtocolConfig(signal),
    staleTime: 30_000,
  });
  const assetsQuery = useQuery({
    queryKey: ['allowlisted-assets', maker],
    queryFn: ({ signal }) => listAllowlistedAssets(maker, signal),
    staleTime: 15_000,
  });
  const rpcUrl = import.meta.env.WXT_PUBLIC_SOLANA_RPC_HTTP;
  const usdcDecimalsQuery = useQuery({
    queryKey: ['configured-usdc-decimals', configQuery.data?.usdcMint],
    queryFn: ({ signal }) =>
      loadFinalizedConfiguredUsdcDecimals({ rpcUrl: rpcUrl!, config: configQuery.data!, signal }),
    enabled: Boolean(rpcUrl && configQuery.data),
    staleTime: 30_000,
  });
  const candidates = useMemo(
    () =>
      (assetsQuery.data?.items ?? []).filter(
        (asset) =>
          asset.mint !== context.mint &&
          asset.standard === 'metaplex_nft' &&
          asset.tokenProgram === CLASSIC_TOKEN_PROGRAM &&
          asset.allowlisted,
      ),
    [assetsQuery.data?.items, context.mint],
  );

  useEffect(() => {
    setPrepared(null);
    setMakerWorkflows(null);
    setError(null);
  }, [note, selectedMints, ttlHours, usdc]);

  const toggleMint = (mint: string): void => {
    const maximum = Math.min(configQuery.data?.maxGiveNfts ?? 0, P0_EVIDENCED_MAX_GIVE_NFTS);
    setSelectedMints((current) =>
      current.includes(mint)
        ? current.filter((candidate) => candidate !== mint)
        : current.length < maximum
          ? [...current, mint]
          : current,
    );
  };

  const prepare = async (): Promise<void> => {
    const config = configQuery.data;
    if (!config || !rpcUrl) {
      setError('Protocol config or Solana RPC is unavailable.');
      return;
    }
    if (context.standardHint !== 'classic_nft') {
      setError('Desk MVP can request only a classic SPL Token NFT.');
      return;
    }
    if (config.programId !== import.meta.env.WXT_PUBLIC_PROGRAM_ID) {
      setError('API program domain differs from this extension build.');
      return;
    }
    setPreparing(true);
    setError(null);
    try {
      const cluster = import.meta.env.WXT_PUBLIC_SOLANA_CLUSTER;
      if (cluster !== 'localnet' && cluster !== 'devnet') {
        throw new Error('This extension build has no supported Solana cluster configuration.');
      }
      const exactNote = assertNote(note);
      const amount = parseOptionalTokenAmount(usdc, usdcDecimalsQuery.data?.decimals ?? -1);
      const chain = await loadFinalizedComposerState({
        rpcUrl,
        config,
        maker,
        targetMint: context.mint,
        giveMints: selectedMints,
        ...(amount === undefined ? {} : { usdcAmountBaseUnits: amount }),
      });
      const ttlSeconds = BigInt(ttlHours) * 3_600n;
      const expiryUnix = expiryFromTtl({
        nowUnix: chain.chainUnix,
        ttlSeconds,
        maxTtlSeconds: config.maxOfferTtlSeconds,
      });
      const result = await prepareOfferDraft({
        clusterGenesisHash: config.clusterGenesisHash,
        programId: config.programId,
        maker,
        targetMint: context.mint,
        targetAllowlist: chain.targetAllowlist,
        makerStateExists: chain.makerStateExists,
        nonce: chain.minNonce.toString(),
        saltHex: randomSaltHex(),
        expiryUnix,
        giveNfts: chain.giveNfts,
        ...(chain.usdc === undefined ? {} : { usdc: chain.usdc }),
        recentFinalizedSlot: chain.checkedSlot,
      });
      const workflows = await prepareMakerWorkflowReview({
        prepared: result,
        config,
        wallet: {
          tabId: context.tabId,
          origin: new URL(context.routeKey).origin,
          routeKey: context.routeKey,
          targetMint: context.mint,
          address: maker,
          chain: cluster === 'localnet' ? 'solana:localnet' : 'solana:devnet',
        },
        rpcUrl,
      });
      setPrepared(result);
      setMakerWorkflows(workflows);
      setPreparedNote(exactNote);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Exact offer preparation failed closed.');
    } finally {
      setPreparing(false);
    }
  };

  const validTtls = TTL_OPTIONS.filter(
    (hours) => hours * 3_600 <= (configQuery.data?.maxOfferTtlSeconds ?? 0),
  );
  return (
    <div className="space-y-4">
      <Card className="space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[11px] uppercase tracking-[0.15em] text-cyan-300">Make offer</p>
            <p className="mt-1 text-sm font-semibold">Select at least one maker NFT</p>
          </div>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
        <div className="rounded-xl border border-white/8 p-3 text-xs">
          <p className="text-slate-500">You want this exact NFT</p>
          <p className="mt-1 break-all font-mono text-slate-200">{context.mint}</p>
        </div>
        <div>
          <div className="mb-2 flex items-center justify-between">
            <p className="text-xs font-semibold text-slate-300">Your API candidates</p>
            <Badge>
              {selectedMints.length}/
              {configQuery.data
                ? Math.min(configQuery.data.maxGiveNfts, P0_EVIDENCED_MAX_GIVE_NFTS)
                : '—'}
            </Badge>
          </div>
          {assetsQuery.isLoading ? (
            <p className="text-xs text-slate-500">Loading asset candidates…</p>
          ) : candidates.length === 0 ? (
            <p className="rounded-xl border border-white/8 p-3 text-xs text-slate-500">
              No classic, allowlisted asset candidate is available. Cash-only creation is not
              exposed by the Desk MVP composer.
            </p>
          ) : (
            <div className="space-y-2">
              {candidates.map((asset) => {
                const checked = selectedMints.includes(asset.mint);
                return (
                  <label
                    key={asset.mint}
                    className="flex cursor-pointer items-start gap-3 rounded-xl border border-white/8 p-3"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleMint(asset.mint)}
                      className="mt-0.5 accent-cyan-300"
                    />
                    <span className="min-w-0 text-xs">
                      <span className="block font-semibold text-slate-200">{assetName(asset)}</span>
                      <span className="mt-1 block break-all font-mono text-slate-500">
                        {asset.mint}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          )}
          <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
            These are discovery candidates only. Every selected source and allowlist entry is
            independently re-read from finalized Solana RPC before review.
          </p>
        </div>
        <label className="block text-xs text-slate-400">
          Optional Test USDC you also give
          <input
            value={usdc}
            onChange={(event) => setUsdc(event.target.value)}
            inputMode="decimal"
            placeholder={
              usdcDecimalsQuery.data
                ? `0.${'0'.repeat(Math.max(0, usdcDecimalsQuery.data.decimals - 1))}1`
                : 'Loading finalized precision…'
            }
            className="mt-2 w-full rounded-xl border border-white/10 bg-black/20 px-3 py-2 text-slate-100 outline-none focus:border-cyan-300/50"
          />
        </label>
        <label className="block text-xs text-slate-400">
          Expiry from finalized chain time
          <select
            value={ttlHours}
            onChange={(event) => setTtlHours(event.target.value)}
            className="mt-2 w-full rounded-xl border border-white/10 bg-[#0b1722] px-3 py-2 text-slate-100"
          >
            {validTtls.map((hours) => (
              <option key={hours} value={hours}>
                {hours} hour{hours === 1 ? '' : 's'}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-slate-400">
          Optional note (offchain, unsigned)
          <textarea
            value={note}
            onChange={(event) => {
              setNote((current) => retainWithinCodePointLimit(current, event.target.value, 140));
            }}
            rows={3}
            className="mt-2 w-full resize-none rounded-xl border border-white/10 bg-black/20 px-3 py-2 text-slate-100 outline-none focus:border-cyan-300/50"
          />
        </label>
        {error ? (
          <p className="rounded-xl border border-red-300/15 bg-red-300/8 p-3 text-xs leading-relaxed text-red-100">
            {error}
          </p>
        ) : null}
        <Button
          className="w-full"
          variant="secondary"
          disabled={
            preparing ||
            selectedMints.length === 0 ||
            configQuery.isLoading ||
            assetsQuery.isLoading ||
            (usdc.trim().length > 0 && !usdcDecimalsQuery.data)
          }
          onClick={() => void prepare()}
        >
          {preparing ? 'Reading finalized chain state…' : 'Review canonical offer'}
        </Button>
      </Card>
      {prepared && makerWorkflows && configQuery.data ? (
        <PreparedConfirmation
          prepared={prepared}
          config={configQuery.data}
          {...(preparedNote === undefined ? {} : { note: preparedNote })}
          economicActionsEnabled={context.economicActionsEnabled}
          makerWorkflows={makerWorkflows}
        />
      ) : null}
    </div>
  );
}
