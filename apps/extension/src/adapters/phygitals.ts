import { isSolanaPublicKey } from './base58';
import {
  redactAddress,
  type DetectedStandard,
  type DetectionResult,
  type MarketplaceAdapter,
} from './types';

const HOSTS = ['phygitals.com', 'www.phygitals.com'] as const;
const CARD_ROUTE = /^\/card\/([^/?#]+)\/?$/;
const MAX_HYDRATION_BYTES = 512_000;
const MAX_HYDRATION_QUERIES = 100;
const MAX_RECORDS_PER_QUERY = 100;

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

function mapStandard(value: unknown): DetectedStandard {
  if (typeof value !== 'string') return 'unknown';
  switch (value.toUpperCase()) {
    case 'NFT':
    case 'METAPLEX_NFT':
      return 'classic_nft';
    case 'TOKEN_2022_NFT':
      return 'token_2022_nft';
    case 'PNFT':
    case 'PROGRAMMABLE_NFT':
      return 'pnft';
    case 'CNFT':
    case 'COMPRESSED_NFT':
      return 'cnft';
    case 'CORE_NFT':
    case 'MPL_CORE':
      return 'core_nft';
    default:
      return 'unknown';
  }
}

function queryDataRecords(root: UnknownRecord): UnknownRecord[] {
  const props = asRecord(root.props);
  const pageProps = asRecord(props?.pageProps);
  const dehydratedState = asRecord(pageProps?.dehydratedState);
  const queries = dehydratedState?.queries;
  if (!Array.isArray(queries) || queries.length > MAX_HYDRATION_QUERIES) return [];

  return queries.flatMap((query) => {
    const state = asRecord(asRecord(query)?.state);
    const data = asRecord(state?.data);
    const json = data?.json;
    if (Array.isArray(json)) {
      if (json.length > MAX_RECORDS_PER_QUERY) return [];
      return json.map(asRecord).filter(Boolean) as UnknownRecord[];
    }
    const record = asRecord(json);
    return record ? [record] : [];
  });
}

function getHydrationRoot(document: Document): UnknownRecord | null {
  const raw = document.querySelector<HTMLScriptElement>('#__NEXT_DATA__')?.textContent;
  if (!raw || raw.length > MAX_HYDRATION_BYTES) return null;
  try {
    return asRecord(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

function getCanonicalUrl(document: Document, url: URL, slug: string): string | null {
  const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href;
  if (!canonical) return null;
  try {
    const parsed = new URL(canonical);
    const match = CARD_ROUTE.exec(parsed.pathname);
    if (
      parsed.protocol !== 'https:' ||
      !HOSTS.includes(parsed.hostname as (typeof HOSTS)[number]) ||
      match?.[1] !== slug
    ) {
      return null;
    }
    return `${url.protocol}//${url.host}/card/${slug}`;
  } catch {
    return null;
  }
}

export class PhygitalsAdapter implements MarketplaceAdapter {
  readonly id = 'phygitals' as const;
  readonly hosts = HOSTS;

  matches(url: URL): boolean {
    return (
      url.protocol === 'https:' &&
      url.port === '' &&
      this.hosts.includes(url.hostname as (typeof HOSTS)[number]) &&
      CARD_ROUTE.test(url.pathname)
    );
  }

  async detect({ url, document }: { url: URL; document: Document }): Promise<DetectionResult> {
    if (
      url.protocol !== 'https:' ||
      url.port !== '' ||
      !this.hosts.includes(url.hostname as (typeof HOSTS)[number])
    ) {
      return {
        kind: 'unsupported',
        marketplace: this.id,
        reasonCode: 'HOST_NOT_ALLOWLISTED',
      };
    }

    const routeMatch = CARD_ROUTE.exec(url.pathname);
    if (!routeMatch) {
      return {
        kind: 'unsupported',
        marketplace: this.id,
        reasonCode: 'NOT_CARD_ROUTE',
      };
    }

    let slug: string;
    try {
      slug = decodeURIComponent(routeMatch[1]!);
    } catch {
      return {
        kind: 'unresolved',
        marketplace: this.id,
        reasonCode: 'MALFORMED_ROUTE_ENCODING',
      };
    }
    const canonicalUrl = getCanonicalUrl(document, url, slug);
    if (!canonicalUrl) {
      return {
        kind: 'unresolved',
        marketplace: this.id,
        reasonCode: 'CANONICAL_ROUTE_MISMATCH',
      };
    }

    const root = getHydrationRoot(document);
    if (!root) {
      return {
        kind: 'unresolved',
        marketplace: this.id,
        reasonCode: 'HYDRATION_DATA_MISSING',
      };
    }

    const matchedRecords = queryDataRecords(root).filter((record) => record.slug === slug);
    const candidates = new Map<string, UnknownRecord>();
    for (const record of matchedRecords) {
      const primary = typeof record.address === 'string' ? record.address : null;
      const reissued = typeof record.reissued_address === 'string' ? record.reissued_address : null;

      if (primary && isSolanaPublicKey(primary)) candidates.set(primary, record);
      if (reissued && isSolanaPublicKey(reissued)) candidates.set(reissued, record);
    }

    if (candidates.size === 0) {
      return {
        kind: 'unresolved',
        marketplace: this.id,
        reasonCode: 'MINT_NOT_FOUND',
      };
    }
    if (candidates.size !== 1) {
      return {
        kind: 'unresolved',
        marketplace: this.id,
        reasonCode: 'CONFLICTING_MINT_CANDIDATES',
      };
    }

    const candidate = candidates.entries().next().value;
    if (!candidate) {
      return {
        kind: 'unresolved',
        marketplace: this.id,
        reasonCode: 'MINT_NOT_FOUND',
      };
    }
    const [mintCandidate, record] = candidate;
    return {
      kind: 'resolved',
      marketplace: this.id,
      mintCandidate,
      canonicalUrl,
      marketplaceSlug: slug,
      standardHint: mapStandard(record.token_standard),
      confidence: 'high',
      evidence: [
        { source: 'canonical_slug', redactedValue: slug.slice(0, 64) },
        { source: 'hydration_asset', redactedValue: redactAddress(mintCandidate) },
      ],
    };
  }
}

export const phygitalsAdapter = new PhygitalsAdapter();
