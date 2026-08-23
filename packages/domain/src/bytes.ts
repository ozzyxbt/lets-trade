const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const BASE64_DIGITS = new Int16Array(128).fill(-1);
for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
  BASE64_DIGITS[BASE64_ALPHABET.charCodeAt(index)] = index;
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

export function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const sharedLength = Math.min(left.length, right.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const difference = left[index]! - right[index]!;
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

export function bytesToHex(bytes: Uint8Array): string {
  let result = '';
  for (const byte of bytes) result += byte.toString(16).padStart(2, '0');
  return result;
}

export function hexToBytes(value: string): Uint8Array {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(value)) {
    throw new Error('Hex input must contain complete hexadecimal byte pairs');
  }
  const result = new Uint8Array(value.length / 2);
  for (let index = 0; index < result.length; index += 1) {
    result[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return result;
}

/** Browser-safe strict RFC 4648 base64 encoding. */
export function bytesToBase64(bytes: Uint8Array): string {
  let result = '';
  for (let offset = 0; offset < bytes.length; offset += 3) {
    const first = bytes[offset]!;
    const second = bytes[offset + 1];
    const third = bytes[offset + 2];
    const packed = (first << 16) | ((second ?? 0) << 8) | (third ?? 0);
    result += BASE64_ALPHABET[(packed >>> 18) & 0x3f];
    result += BASE64_ALPHABET[(packed >>> 12) & 0x3f];
    result += second === undefined ? '=' : BASE64_ALPHABET[(packed >>> 6) & 0x3f];
    result += third === undefined ? '=' : BASE64_ALPHABET[packed & 0x3f];
  }
  return result;
}

/** Browser-safe strict RFC 4648 base64 decoding. */
export function base64ToBytes(value: string): Uint8Array {
  if (
    value.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    throw new Error('Invalid canonical base64');
  }

  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const result = new Uint8Array((value.length / 4) * 3 - padding);
  let outputOffset = 0;

  for (let offset = 0; offset < value.length; offset += 4) {
    const first = BASE64_DIGITS[value.charCodeAt(offset)]!;
    const second = BASE64_DIGITS[value.charCodeAt(offset + 1)]!;
    const thirdCharacter = value[offset + 2]!;
    const fourthCharacter = value[offset + 3]!;
    const third = thirdCharacter === '=' ? 0 : BASE64_DIGITS[thirdCharacter.charCodeAt(0)]!;
    const fourth = fourthCharacter === '=' ? 0 : BASE64_DIGITS[fourthCharacter.charCodeAt(0)]!;
    const packed = (first << 18) | (second << 12) | (third << 6) | fourth;

    if (outputOffset < result.length) result[outputOffset++] = (packed >>> 16) & 0xff;
    if (outputOffset < result.length) result[outputOffset++] = (packed >>> 8) & 0xff;
    if (outputOffset < result.length) result[outputOffset++] = packed & 0xff;
  }

  // Reject alternative padded representations whose unused bits are non-zero.
  if (bytesToBase64(result) !== value) {
    throw new Error('Base64 input is not canonical');
  }
  return result;
}
