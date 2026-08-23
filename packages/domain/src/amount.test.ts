import { describe, expect, it } from 'vitest';

import {
  AmountParseError,
  formatBaseUnits,
  parseDecimalAmountToBaseUnits,
  parsePositiveDecimalAmountToBaseUnits,
} from './amount.js';
import { U64_MAX } from './integers.js';

describe('exact token amount parsing', () => {
  it('parses zero and exact fractional amounts without floating point', () => {
    expect(parseDecimalAmountToBaseUnits('0', 6)).toBe(0n);
    expect(parseDecimalAmountToBaseUnits('0.000001', 6)).toBe(1n);
    expect(parseDecimalAmountToBaseUnits('12.3456', 6)).toBe(12_345_600n);
    expect(parseDecimalAmountToBaseUnits('18446744073709551615', 0)).toBe(U64_MAX);
  });

  it('rejects excessive precision instead of rounding, including trailing zeroes', () => {
    expect(() => parseDecimalAmountToBaseUnits('1.0000000', 6)).toThrowError(
      expect.objectContaining({ code: 'too_many_decimals' }),
    );
    expect(() => parseDecimalAmountToBaseUnits('0.1', 0)).toThrowError(AmountParseError);
  });

  it.each(['1,25', '1 000', ' 1', '1 ', '+1', '-1', '1e3', '.5', '1.', '01'])(
    'rejects ambiguous or locale-dependent input %j',
    (input) => {
      expect(() => parseDecimalAmountToBaseUnits(input, 6)).toThrowError(
        expect.objectContaining({ code: 'invalid_format' }),
      );
    },
  );

  it('rejects u64 overflow before an amount reaches a transaction builder', () => {
    expect(() => parseDecimalAmountToBaseUnits('18446744073709551616', 0)).toThrowError(
      expect.objectContaining({ code: 'u64_overflow' }),
    );
    expect(() => parseDecimalAmountToBaseUnits('18446744073709.551616', 6)).toThrowError(
      expect.objectContaining({ code: 'u64_overflow' }),
    );
  });

  it('offers a positive-only parser for optional USDC legs', () => {
    expect(() => parsePositiveDecimalAmountToBaseUnits('0', 6)).toThrowError(
      expect.objectContaining({ code: 'not_positive' }),
    );
    expect(parsePositiveDecimalAmountToBaseUnits('0.000001', 6)).toBe(1n);
  });

  it('formats u64 values exactly', () => {
    expect(formatBaseUnits(12_345_600n, 6)).toBe('12.345600');
    expect(formatBaseUnits('12345600', 6, { trimTrailingZeros: true })).toBe('12.3456');
    expect(formatBaseUnits(1n, 6)).toBe('0.000001');
    expect(formatBaseUnits(U64_MAX, 0)).toBe('18446744073709551615');
    expect(() => formatBaseUnits('01', 6)).toThrow(AmountParseError);
  });
});
