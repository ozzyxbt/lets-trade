import { U64_MAX } from './integers.js';

export type AmountParseErrorCode =
  | 'invalid_decimals'
  | 'invalid_format'
  | 'too_many_decimals'
  | 'u64_overflow'
  | 'not_positive';

export class AmountParseError extends Error {
  public readonly code: AmountParseErrorCode;

  public constructor(code: AmountParseErrorCode, message: string) {
    super(message);
    this.name = 'AmountParseError';
    this.code = code;
  }
}

function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new AmountParseError(
      'invalid_decimals',
      'Token decimals must be an integer between 0 and 255',
    );
  }
}

/**
 * Converts an ASCII decimal UI amount to exact u64 base units. It never uses
 * floating point, never rounds, and intentionally rejects locale separators,
 * exponent notation, signs, whitespace, and excessive fractional precision.
 */
export function parseDecimalAmountToBaseUnits(input: string, decimals: number): bigint {
  assertDecimals(decimals);
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(input);
  if (match === null) {
    throw new AmountParseError(
      'invalid_format',
      'Amount must be an unsigned ASCII decimal without separators or whitespace',
    );
  }

  const whole = match[1]!;
  const fraction = match[2] ?? '';
  if (fraction.length > decimals) {
    throw new AmountParseError(
      'too_many_decimals',
      `Amount has ${fraction.length} fractional digits; token supports ${decimals}`,
    );
  }

  // A u64 has at most 20 decimal digits. This bounds untrusted BigInt parsing
  // while still permitting leading fractional zeroes at high token decimals.
  if (whole.length > 20 || input.length > decimals + 22) {
    throw new AmountParseError('u64_overflow', 'Amount exceeds u64 base units');
  }

  const scale = 10n ** BigInt(decimals);
  const fractionBaseUnits =
    fraction.length === 0 ? 0n : BigInt(fraction) * 10n ** BigInt(decimals - fraction.length);
  const amount = BigInt(whole) * scale + fractionBaseUnits;
  if (amount > U64_MAX) {
    throw new AmountParseError('u64_overflow', 'Amount exceeds u64 base units');
  }
  return amount;
}

export function parsePositiveDecimalAmountToBaseUnits(input: string, decimals: number): bigint {
  const amount = parseDecimalAmountToBaseUnits(input, decimals);
  if (amount === 0n) {
    throw new AmountParseError('not_positive', 'Amount must be positive');
  }
  return amount;
}

export function formatBaseUnits(
  amount: bigint | string,
  decimals: number,
  options: { readonly trimTrailingZeros?: boolean } = {},
): string {
  assertDecimals(decimals);
  let parsed: bigint;
  try {
    parsed = typeof amount === 'bigint' ? amount : BigInt(amount);
  } catch {
    throw new AmountParseError('invalid_format', 'Base units must be a u64 integer');
  }
  if (
    parsed < 0n ||
    parsed > U64_MAX ||
    (typeof amount === 'string' && parsed.toString() !== amount)
  ) {
    throw new AmountParseError('u64_overflow', 'Base units must be a canonical u64');
  }

  if (decimals === 0) return parsed.toString();
  const digits = parsed.toString().padStart(decimals + 1, '0');
  const split = digits.length - decimals;
  const whole = digits.slice(0, split);
  let fraction = digits.slice(split);
  if (options.trimTrailingZeros === true) fraction = fraction.replace(/0+$/, '');
  return fraction.length === 0 ? whole : `${whole}.${fraction}`;
}
