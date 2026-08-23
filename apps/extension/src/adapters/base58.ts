const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

const BASE58_INDEX = new Map(
  [...BASE58_ALPHABET].map((character, index) => [character, index] as const),
);

/** Decode only for validation. No token amount or economic value is represented here. */
export function decodeBase58(value: string): Uint8Array | null {
  if (value.length === 0) return null;

  let numericValue = 0n;
  for (const character of value) {
    const digit = BASE58_INDEX.get(character);
    if (digit === undefined) return null;
    numericValue = numericValue * 58n + BigInt(digit);
  }

  const significant: number[] = [];
  while (numericValue > 0n) {
    significant.push(Number(numericValue & 0xffn));
    numericValue >>= 8n;
  }
  significant.reverse();

  let leadingZeros = 0;
  while (leadingZeros < value.length && value[leadingZeros] === '1') leadingZeros += 1;

  const decoded = new Uint8Array(leadingZeros + significant.length);
  decoded.set(significant, leadingZeros);
  return decoded;
}

export function isSolanaPublicKey(value: string): boolean {
  if (value.length < 32 || value.length > 44) return false;
  return decodeBase58(value)?.byteLength === 32;
}
