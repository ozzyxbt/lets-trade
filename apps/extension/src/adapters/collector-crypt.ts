import { isSolanaPublicKey } from './base58';
import { redactAddress, type DetectionResult, type MarketplaceAdapter } from './types';

const HOSTS = ['collectorcrypt.com', 'www.collectorcrypt.com'] as const;
const ASSET_ROUTE = /^\/assets\/solana\/([^/?#]+)\/?$/;

function normalizedAssetUrl(url: URL, mint: string): string {
  return `${url.protocol}//${url.host}/assets/solana/${mint}`;
}

export class CollectorCryptAdapter implements MarketplaceAdapter {
  readonly id = 'collector_crypt' as const;
  readonly hosts = HOSTS;

  matches(url: URL): boolean {
    return (
      url.protocol === 'https:' &&
      url.port === '' &&
      this.hosts.includes(url.hostname as (typeof HOSTS)[number]) &&
      ASSET_ROUTE.test(url.pathname)
    );
  }

  async detect({ url }: { url: URL; document: Document }): Promise<DetectionResult> {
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

    const routeMatch = ASSET_ROUTE.exec(url.pathname);
    if (!routeMatch) {
      return {
        kind: 'unsupported',
        marketplace: this.id,
        reasonCode: 'NOT_ASSET_ROUTE',
      };
    }

    let mintCandidate: string;
    try {
      mintCandidate = decodeURIComponent(routeMatch[1]!);
    } catch {
      return {
        kind: 'unresolved',
        marketplace: this.id,
        reasonCode: 'MALFORMED_ROUTE_ENCODING',
      };
    }

    if (mintCandidate !== routeMatch[1]) {
      return {
        kind: 'unresolved',
        marketplace: this.id,
        reasonCode: 'NON_CANONICAL_ROUTE_MINT',
      };
    }

    if (!isSolanaPublicKey(mintCandidate)) {
      return {
        kind: 'unresolved',
        marketplace: this.id,
        reasonCode: 'INVALID_ROUTE_MINT',
      };
    }

    return {
      kind: 'resolved',
      marketplace: this.id,
      mintCandidate,
      canonicalUrl: normalizedAssetUrl(url, mintCandidate),
      marketplaceSlug: mintCandidate,
      standardHint: 'unknown',
      confidence: 'high',
      evidence: [{ source: 'route_mint', redactedValue: redactAddress(mintCandidate) }],
    };
  }
}

export const collectorCryptAdapter = new CollectorCryptAdapter();
