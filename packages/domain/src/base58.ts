const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

const BASE58_DIGITS = new Int16Array(128).fill(-1);

for (let index = 0; index < BASE58_ALPHABET.length; index += 1) {
  BASE58_DIGITS[BASE58_ALPHABET.charCodeAt(index)] = index;
}

/**
 * Decodes canonical Bitcoin/Solana base58 without relying on Buffer or a Node
 * crypto package. Invalid alphabet characters are rejected.
 */
export function decodeBase58(value: string): Uint8Array {
  if (value.length === 0) {
    return new Uint8Array();
  }

  let numericValue = 0n;
  for (const character of value) {
    const codePoint = character.charCodeAt(0);
    const digit = codePoint < BASE58_DIGITS.length ? BASE58_DIGITS[codePoint] : -1;
    if (digit === undefined || digit < 0) {
      throw new Error(`Invalid base58 character: ${JSON.stringify(character)}`);
    }
    numericValue = numericValue * 58n + BigInt(digit);
  }

  const significantBytes: number[] = [];
  while (numericValue > 0n) {
    significantBytes.push(Number(numericValue & 0xffn));
    numericValue >>= 8n;
  }
  significantBytes.reverse();

  let leadingZeroCount = 0;
  while (leadingZeroCount < value.length && value[leadingZeroCount] === '1') {
    leadingZeroCount += 1;
  }

  const result = new Uint8Array(leadingZeroCount + significantBytes.length);
  result.set(significantBytes, leadingZeroCount);
  return result;
}

/** Encodes bytes using the canonical Bitcoin/Solana base58 alphabet. */
export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) {
    return '';
  }

  let leadingZeroCount = 0;
  while (leadingZeroCount < bytes.length && bytes[leadingZeroCount] === 0) {
    leadingZeroCount += 1;
  }

  let numericValue = 0n;
  for (const byte of bytes) {
    numericValue = (numericValue << 8n) | BigInt(byte);
  }

  let encoded = '';
  while (numericValue > 0n) {
    const digit = Number(numericValue % 58n);
    encoded = BASE58_ALPHABET[digit] + encoded;
    numericValue /= 58n;
  }

  return '1'.repeat(leadingZeroCount) + encoded;
}

export function decodeBase58Bytes(value: string, expectedLength: number): Uint8Array {
  const bytes = decodeBase58(value);
  if (bytes.length !== expectedLength) {
    throw new Error(`Expected ${expectedLength} decoded bytes, received ${bytes.length}`);
  }
  return bytes;
}
