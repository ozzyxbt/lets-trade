import {
  DeskApiClient,
  type OfferDetailResponse,
  type OfferListItem,
  type ProtocolConfigResponse,
} from '@desk/api-client';
import { formatBaseUnits } from '@desk/domain';

export type { OfferDetailResponse, OfferListItem, ProtocolConfigResponse };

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

export async function listOpenOffers(mint: string, signal?: AbortSignal) {
  return deskApiClient().listOffers(
    { mint, status: 'open' },
    signal === undefined ? undefined : { signal },
  );
}

export async function getOffer(offerHash: string, signal?: AbortSignal) {
  return deskApiClient().getOffer(offerHash, signal === undefined ? undefined : { signal });
}

export async function getProtocolConfig(signal?: AbortSignal) {
  return deskApiClient().config(signal === undefined ? undefined : { signal });
}

export function formatTokenBaseUnits(amount: string, decimals: number): string {
  return formatBaseUnits(amount, decimals, { trimTrailingZeros: true });
}
