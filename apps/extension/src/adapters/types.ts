export type MarketplaceId = 'collector_crypt' | 'phygitals';

export type CollectorCryptEvidenceSource =
  | 'route_mint'
  | 'structured_mint'
  | 'hydration_asset'
  | 'resolver_api';

export type PhygitalsEvidenceSource = 'canonical_slug' | 'hydration_asset' | 'resolver_api';

export type DetectionEvidence = {
  source: CollectorCryptEvidenceSource | PhygitalsEvidenceSource;
  redactedValue: string;
};

export type DetectedStandard =
  | 'classic_nft'
  | 'token_2022_nft'
  | 'pnft'
  | 'cnft'
  | 'core_nft'
  | 'unknown';

export type DetectionResult =
  | {
      kind: 'resolved';
      marketplace: MarketplaceId;
      mintCandidate: string;
      canonicalUrl: string;
      marketplaceSlug?: string;
      standardHint: DetectedStandard;
      evidence: DetectionEvidence[];
      confidence: 'high';
    }
  | {
      kind: 'unsupported' | 'unresolved';
      marketplace: MarketplaceId;
      reasonCode: string;
    };

export interface MarketplaceAdapter {
  readonly id: MarketplaceId;
  readonly hosts: readonly string[];
  matches(url: URL): boolean;
  detect(input: { url: URL; document: Document }): Promise<DetectionResult>;
}

export type PageAssetContext = {
  tabId: number;
  marketplace: MarketplaceId;
  canonicalUrl: string;
  mint: string;
  routeKey: string;
  confidence: 'high';
  standardHint: DetectedStandard;
  evidence: DetectionEvidence[];
  detectedAt: string;
};

export function redactAddress(value: string): string {
  if (value.length < 12) return '[redacted]';
  return `${value.slice(0, 6)}...${value.slice(-6)}`;
}
