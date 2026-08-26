import { describe, expect, it } from 'vitest';

import { encodeSignedIntent } from './signed-intents.js';

describe('signed intent byte layout', () => {
  it('matches the public client golden encoding exactly', () => {
    const intent = {
      intentVersion: 1 as const,
      action: 'asset_preference' as const,
      chain: 'solana' as const,
      clusterGenesisHash: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
      programId: '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
      signer: '11111111111111111111111111111111',
      mint: 'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8',
      acceptingOffers: true,
      issuedAtUnix: '1787529600',
      expiresAtUnix: '1787529900',
      nonce: '41a04d25-79a8-4ff2-aa17-61ddac828904',
    };
    expect(new TextDecoder().decode(encodeSignedIntent(intent))).toBe(
      'DESK_SIGNED_INTENT\u0000[1,"asset_preference","solana","4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi","8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR","11111111111111111111111111111111","CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8",true,"1787529600","1787529900","41a04d25-79a8-4ff2-aa17-61ddac828904"]',
    );
  });
});
