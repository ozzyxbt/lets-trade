const U64_MAX = 0xffff_ffff_ffff_ffffn;

export function retainWithinCodePointLimit(current: string, next: string, maximum: number): string {
  if (!Number.isSafeInteger(maximum) || maximum < 0) throw new Error('Text limit is invalid.');
  return Array.from(next).length <= maximum ? next : current;
}

export class ComposerAmountError extends Error {
  public constructor(
    public readonly code:
      | 'AMOUNT_EMPTY'
      | 'AMOUNT_FORMAT'
      | 'AMOUNT_PRECISION'
      | 'AMOUNT_ZERO'
      | 'AMOUNT_OVERFLOW',
    message: string,
  ) {
    super(message);
    this.name = 'ComposerAmountError';
  }
}

/**
 * Converts a human decimal to exact token base units without ever passing
 * through a JavaScript number. Empty input deliberately means "no USDC leg".
 */
export function parseOptionalTokenAmount(raw: string, decimals: number): string | undefined {
  const value = raw.trim();
  if (value.length === 0) return undefined;
  if (value.length > 256) {
    throw new ComposerAmountError('AMOUNT_OVERFLOW', 'The amount input is too long.');
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new ComposerAmountError('AMOUNT_PRECISION', 'Token decimals are invalid.');
  }
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(value);
  if (!match) {
    throw new ComposerAmountError(
      'AMOUNT_FORMAT',
      'Use plain decimal digits only; signs, commas, and exponent notation are not accepted.',
    );
  }
  const whole = match[1]!;
  const fraction = match[2] ?? '';
  if (fraction.length > decimals) {
    throw new ComposerAmountError(
      'AMOUNT_PRECISION',
      `This token supports at most ${decimals} decimal places.`,
    );
  }
  const digits = `${whole}${fraction.padEnd(decimals, '0')}`.replace(/^0+(?=[0-9])/, '');
  const amount = BigInt(digits);
  if (amount === 0n) {
    throw new ComposerAmountError(
      'AMOUNT_ZERO',
      'Leave USDC blank to omit it, or enter a positive amount.',
    );
  }
  if (amount > U64_MAX) {
    throw new ComposerAmountError('AMOUNT_OVERFLOW', 'The amount exceeds Solana u64 limits.');
  }
  return amount.toString();
}

export function expiryFromTtl(input: {
  nowUnix: bigint;
  ttlSeconds: bigint;
  maxTtlSeconds: number;
}): string {
  if (input.nowUnix < 0n) throw new Error('Chain time cannot be negative.');
  if (input.ttlSeconds <= 0n || input.ttlSeconds > BigInt(input.maxTtlSeconds)) {
    throw new Error(`Expiry must be between 1 and ${input.maxTtlSeconds} seconds from chain time.`);
  }
  const expiry = input.nowUnix + input.ttlSeconds;
  if (expiry > 0x7fff_ffff_ffff_ffffn) throw new Error('Expiry exceeds canonical i64 limits.');
  return expiry.toString();
}
