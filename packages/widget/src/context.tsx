import {
  createDeskSwapClient,
  type AcceptOfferOptions,
  type AcceptOfferResult,
  type AcceptOfferStage,
  type AssetListResponse,
  type CancelOfferOptions,
  type CancelOfferResult,
  type CancelOfferStage,
  type CreateOfferOptions,
  type CreateOfferResult,
  type CreateOfferStage,
  type DeskSwapClient,
  type DeskSwapClientOptions,
  type DeskWalletAdapter,
  type InboxResponse,
  type OfferListResponse,
  type OfferStatus,
  type PrepareOfferParams,
  type StandaloneOfferPayload,
} from '@desk/sdk';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

export type DeskSwapContextValue = Readonly<{
  client: DeskSwapClient;
  wallet: DeskWalletAdapter | null;
  walletAddress: string | null;
}>;

const DeskSwapContext = createContext<DeskSwapContextValue | null>(null);

export type DeskSwapProviderProps = Readonly<{
  /** Pass an existing DeskSwapClient instance OR declarative options below. */
  client?: DeskSwapClient;
  /** Declarative client options when `client` is not supplied directly. */
  options?: Omit<DeskSwapClientOptions, 'wallet'>;
  /** Connected Solana wallet adapter from the host marketplace (e.g. `useWallet()`). */
  wallet?: DeskWalletAdapter | null;
  children: ReactNode;
}>;

export function DeskSwapProvider({
  client: providedClient,
  options,
  wallet = null,
  children,
}: DeskSwapProviderProps) {
  const collectionsKey = options?.collections?.join(',') ?? '';
  const client = useMemo(
    () => providedClient ?? createDeskSwapClient({ ...(options ?? {}), wallet }),
    [
      providedClient,
      options?.apiUrl,
      options?.rpcUrl,
      options?.marketplace,
      options?.protocol,
      options?.cardUrlTemplate,
      collectionsKey,
    ],
  );

  useEffect(() => {
    client.setWallet(wallet);
  }, [client, wallet]);

  const walletAddress = wallet?.publicKey?.toBase58() ?? null;
  const value = useMemo<DeskSwapContextValue>(
    () => ({ client, wallet, walletAddress }),
    [client, wallet, walletAddress],
  );

  return <DeskSwapContext.Provider value={value}>{children}</DeskSwapContext.Provider>;
}

export function useDeskSwap(): DeskSwapContextValue {
  const context = useContext(DeskSwapContext);
  if (context === null) {
    throw new Error('useDeskSwap must be used within a <DeskSwapProvider>.');
  }
  return context;
}

export type QueryState<T> = Readonly<{
  data: T | null;
  loading: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
}>;

/**
 * Headless hook: lists offers for a vaulted card mint (works with NO wallet connected).
 */
export function useAssetOffers(
  mint: string | null | undefined,
  options: {
    readonly status?: OfferStatus;
    readonly limit?: number;
    readonly enabled?: boolean;
  } = {},
): QueryState<OfferListResponse> {
  const { client } = useDeskSwap();
  const [data, setData] = useState<OfferListResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const enabled = (options.enabled ?? true) && Boolean(mint) && client.hasApi();

  const refresh = useCallback(async () => {
    if (!enabled || !mint) return;
    setLoading(true);
    setError(null);
    try {
      const response = await client.listOffersForMint(mint, {
        ...(options.status === undefined ? {} : { status: options.status }),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      });
      setData(response);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoading(false);
    }
  }, [client, enabled, mint, options.limit, options.status]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { data, loading, error, refresh };
}

/**
 * Headless hook: lists inbound and outbound swap offers for a wallet.
 */
export function useDeskInbox(
  addressOverride?: string | null,
  options: { readonly limit?: number; readonly enabled?: boolean } = {},
): QueryState<InboxResponse> {
  const { client, walletAddress } = useDeskSwap();
  const address = addressOverride ?? walletAddress;
  const [data, setData] = useState<InboxResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const enabled = (options.enabled ?? true) && Boolean(address) && client.hasApi();

  const refresh = useCallback(async () => {
    if (!enabled || !address) return;
    setLoading(true);
    setError(null);
    try {
      const response = await client.getInbox(address, {
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      });
      setData(response);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoading(false);
    }
  }, [address, client, enabled, options.limit]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { data, loading, error, refresh };
}

/**
 * Headless hook: lists allowlisted swappable vaulted collectibles owned by a wallet.
 */
export function useAllowlistedAssets(
  ownerOverride?: string | null,
  options: {
    readonly collections?: readonly string[];
    readonly limit?: number;
    readonly enabled?: boolean;
  } = {},
): QueryState<AssetListResponse> {
  const { client, walletAddress } = useDeskSwap();
  const owner = ownerOverride ?? walletAddress;
  const [data, setData] = useState<AssetListResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const enabled = (options.enabled ?? true) && Boolean(owner) && client.hasApi();
  const collectionsKey = options.collections?.join(',') ?? '';

  const refresh = useCallback(async () => {
    if (!enabled || !owner) return;
    setLoading(true);
    setError(null);
    try {
      const response = await client.listAllowlistedAssets(owner, {
        allowlisted: true,
        ...(options.collections === undefined ? {} : { collections: options.collections }),
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      });
      setData(response);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoading(false);
    }
  }, [client, collectionsKey, enabled, options.limit, owner]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { data, loading, error, refresh };
}

export type DeskActionStage = CreateOfferStage | AcceptOfferStage | CancelOfferStage | null;

/**
 * Headless hook: wraps create, accept, and cancel flows with React busy/stage/error state.
 */
export function useDeskSwapActions() {
  const { client } = useDeskSwap();
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<DeskActionStage>(null);
  const [error, setError] = useState<Error | null>(null);

  const createOffer = useCallback(
    async (
      params: PrepareOfferParams,
      options: CreateOfferOptions = {},
    ): Promise<CreateOfferResult> => {
      setBusy(true);
      setError(null);
      try {
        return await client.createOffer(params, {
          ...options,
          onProgress: (nextStage) => {
            setStage(nextStage);
            options.onProgress?.(nextStage);
          },
        });
      } catch (err) {
        const normalized = err instanceof Error ? err : new Error(String(err));
        setError(normalized);
        throw normalized;
      } finally {
        setBusy(false);
      }
    },
    [client],
  );

  const acceptOffer = useCallback(
    async (
      offerOrHash: string | StandaloneOfferPayload,
      options: AcceptOfferOptions = {},
    ): Promise<AcceptOfferResult> => {
      setBusy(true);
      setError(null);
      try {
        return await client.acceptOffer(offerOrHash, {
          ...options,
          onProgress: (nextStage) => {
            setStage(nextStage);
            options.onProgress?.(nextStage);
          },
        });
      } catch (err) {
        const normalized = err instanceof Error ? err : new Error(String(err));
        setError(normalized);
        throw normalized;
      } finally {
        setBusy(false);
      }
    },
    [client],
  );

  const cancelOffer = useCallback(
    async (
      offerOrHash: string | Pick<StandaloneOfferPayload, 'canonicalBytesBase64'>,
      options: CancelOfferOptions = {},
    ): Promise<CancelOfferResult> => {
      setBusy(true);
      setError(null);
      try {
        return await client.cancelOffer(offerOrHash, {
          ...options,
          onProgress: (nextStage) => {
            setStage(nextStage);
            options.onProgress?.(nextStage);
          },
        });
      } catch (err) {
        const normalized = err instanceof Error ? err : new Error(String(err));
        setError(normalized);
        throw normalized;
      } finally {
        setBusy(false);
      }
    },
    [client],
  );

  const clearError = useCallback(() => setError(null), []);

  return { createOffer, acceptOffer, cancelOffer, busy, stage, error, clearError };
}
