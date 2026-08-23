import { collectorCryptAdapter } from './collector-crypt';
import { phygitalsAdapter } from './phygitals';
import type { DetectionResult, MarketplaceAdapter } from './types';

export const marketplaceAdapters: readonly MarketplaceAdapter[] = [
  collectorCryptAdapter,
  phygitalsAdapter,
];

export function adapterFor(url: URL): MarketplaceAdapter | null {
  const matches = marketplaceAdapters.filter((adapter) => adapter.matches(url));
  return matches.length === 1 ? matches[0]! : null;
}

export async function detectMarketplaceAsset(
  url: URL,
  document: Document,
): Promise<DetectionResult | null> {
  const adapter = adapterFor(url);
  return adapter ? adapter.detect({ url, document }) : null;
}
