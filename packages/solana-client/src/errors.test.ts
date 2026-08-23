import { describe, expect, it } from 'vitest';

import { DESK_PROGRAM_ERROR_CODE, mapSolanaError } from './errors.js';

describe('stable error mapping', () => {
  it('maps the exact Anchor custom codes from DeskError order', () => {
    expect(mapSolanaError('custom program error: 0x1770').code).toBe('PROTOCOL_PAUSED');
    expect(mapSolanaError(`Error Number: ${DESK_PROGRAM_ERROR_CODE.offerExpired}`).code).toBe(
      'OFFER_EXPIRED',
    );
    expect(
      mapSolanaError(
        `custom program error: 0x${DESK_PROGRAM_ERROR_CODE.missingDelegate.toString(16)}`,
      ).code,
    ).toBe('DELEGATION_STALE');
    expect(
      mapSolanaError(
        `custom program error: 0x${DESK_PROGRAM_ERROR_CODE.assetNotAllowlisted.toString(16)}`,
      ).code,
    ).toBe('ALLOWLIST_REJECTED');
    expect(mapSolanaError('custom program error: 0xffff').code).toBe('UNKNOWN_PROGRAM_ERROR');
  });

  it('normalizes wallet cancellation and expired blockhash failures', () => {
    expect(mapSolanaError({ code: 4001, message: 'User rejected the request' }).code).toBe(
      'USER_CANCELLED',
    );
    expect(mapSolanaError(new Error('Blockhash not found')).code).toBe('BLOCKHASH_EXPIRED');
  });
});
