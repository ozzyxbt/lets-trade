import {
  DeskApiClient,
  type AssetListResponse,
  type CancelObservationRequest,
  type CancelObservationResponse,
  type CreateOfferRequest,
  type InboxResponse,
  type OfferDetailResponse,
  type OfferListItem,
  type OfferAttemptRequest,
  type OfferAttemptResponse,
  type ProtocolConfigResponse,
} from '@desk/api-client';
import { formatBaseUnits } from '@desk/domain';

export type {
  AssetListResponse,
  CancelObservationRequest,
  CancelObservationResponse,
  CreateOfferRequest,
  InboxResponse,
  OfferDetailResponse,
  OfferListItem,
  OfferAttemptRequest,
  OfferAttemptResponse,
  ProtocolConfigResponse,
};
export type InboxItem = InboxResponse['items'][number];
export type WalletAsset = AssetListResponse['items'][number];

function apiBaseUrl(): string {
  const value = import.meta.env.WXT_PUBLIC_API_URL;
  if (!value) throw new Error('WXT_PUBLIC_API_URL is not configured');
  return value.replace(/\/$/, '');
}

let cachedClient: { baseUrl: string; client: DeskApiClient } | undefined;

export function deskApiClient(): DeskApiClient {
  const baseUrl = apiBaseUrl();
  if (cachedClient?.baseUrl !== baseUrl) {
    // Browser fetch is a host method and must retain the Window receiver when
    // the API client stores and invokes it later.
    cachedClient = {
      baseUrl,
      client: new DeskApiClient({ baseUrl, fetch: globalThis.fetch.bind(globalThis) }),
    };
  }
  return cachedClient.client;
}

export async function listOpenOffers(mint: string, signal?: AbortSignal, cursor?: string) {
  return deskApiClient().listOffers(
    { mint, status: 'open', ...(cursor === undefined ? {} : { cursor }) },
    signal === undefined ? undefined : { signal },
  );
}

export async function getOffer(offerHash: string, signal?: AbortSignal) {
  return deskApiClient().getOffer(offerHash, signal === undefined ? undefined : { signal });
}

export async function getProtocolConfig(signal?: AbortSignal) {
  return deskApiClient().config(signal === undefined ? undefined : { signal });
}

export async function listInbox(address: string, signal?: AbortSignal, cursor?: string) {
  return deskApiClient().listInbox(
    { address, limit: 100, ...(cursor === undefined ? {} : { cursor }) },
    signal === undefined ? undefined : { signal },
  );
}

export async function listAllowlistedAssets(owner: string, signal?: AbortSignal, cursor?: string) {
  return deskApiClient().listAssets(
    { owner, allowlisted: true, limit: 100, ...(cursor === undefined ? {} : { cursor }) },
    signal === undefined ? undefined : { signal },
  );
}

export async function publishOffer(request: CreateOfferRequest, signal?: AbortSignal) {
  return deskApiClient().createOffer(request, signal === undefined ? undefined : { signal });
}

export async function recordCancelObservation(
  offerHash: string,
  request: CancelObservationRequest,
  signal?: AbortSignal,
) {
  return deskApiClient().recordCancelObservation(
    offerHash,
    request,
    signal === undefined ? undefined : { signal },
  );
}

export async function recordOfferAttempt(
  offerHash: string,
  request: OfferAttemptRequest,
  signal?: AbortSignal,
) {
  return deskApiClient().recordOfferAttempt(
    offerHash,
    request,
    signal === undefined ? undefined : { signal },
  );
}

export function formatTokenBaseUnits(amount: string, decimals: number): string {
  return formatBaseUnits(amount, decimals, { trimTrailingZeros: true });
}
