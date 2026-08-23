import { z } from 'zod';

export const U64_MAX = (1n << 64n) - 1n;
export const I64_MIN = -(1n << 63n);
export const I64_MAX = (1n << 63n) - 1n;

function isCanonicalIntegerInRange(value: string, minimum: bigint, maximum: bigint): boolean {
  if (!/^-?(?:0|[1-9][0-9]*)$/.test(value)) return false;
  try {
    const parsed = BigInt(value);
    return parsed.toString() === value && parsed >= minimum && parsed <= maximum;
  } catch {
    return false;
  }
}

export const U64DecimalStringSchema = z
  .string()
  .refine((value) => isCanonicalIntegerInRange(value, 0n, U64_MAX), {
    message: 'Expected a canonical unsigned u64 decimal string',
  });

export const PositiveU64DecimalStringSchema = U64DecimalStringSchema.refine(
  (value) => value !== '0',
  { message: 'Expected a positive u64 decimal string' },
);

export const I64DecimalStringSchema = z
  .string()
  .refine((value) => isCanonicalIntegerInRange(value, I64_MIN, I64_MAX), {
    message: 'Expected a canonical signed i64 decimal string',
  });

export const U64InputSchema = z
  .union([U64DecimalStringSchema, z.bigint().min(0n).max(U64_MAX)])
  .transform((value) => value.toString());

export const PositiveU64InputSchema = z
  .union([PositiveU64DecimalStringSchema, z.bigint().min(1n).max(U64_MAX)])
  .transform((value) => value.toString());

export const I64InputSchema = z
  .union([I64DecimalStringSchema, z.bigint().min(I64_MIN).max(I64_MAX)])
  .transform((value) => value.toString());

export function parseU64(value: string | bigint): bigint {
  return BigInt(U64InputSchema.parse(value));
}

export function parseI64(value: string | bigint): bigint {
  return BigInt(I64InputSchema.parse(value));
}
