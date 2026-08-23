import type { DetectedStandard } from './types';

export type SettlementCapability =
  | { selectable: true }
  | {
      selectable: false;
      reason:
        | 'TOKEN_2022_CAPABILITY_DISABLED'
        | 'PROGRAMMABLE_NFT_UNSUPPORTED'
        | 'COMPRESSED_NFT_UNSUPPORTED'
        | 'METAPLEX_CORE_UNSUPPORTED'
        | 'UNKNOWN_STANDARD';
    };

export function settlementCapability(
  standard: DetectedStandard,
  options: { token2022Enabled?: boolean } = {},
): SettlementCapability {
  switch (standard) {
    case 'classic_nft':
      return { selectable: true };
    case 'token_2022_nft':
      return options.token2022Enabled
        ? { selectable: true }
        : { selectable: false, reason: 'TOKEN_2022_CAPABILITY_DISABLED' };
    case 'pnft':
      return { selectable: false, reason: 'PROGRAMMABLE_NFT_UNSUPPORTED' };
    case 'cnft':
      return { selectable: false, reason: 'COMPRESSED_NFT_UNSUPPORTED' };
    case 'core_nft':
      return { selectable: false, reason: 'METAPLEX_CORE_UNSUPPORTED' };
    case 'unknown':
      return { selectable: false, reason: 'UNKNOWN_STANDARD' };
  }
}
