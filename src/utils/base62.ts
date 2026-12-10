const BASE62_CHARS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** Encodes a non-negative safe integer as base62 (0-9, a-z, A-Z). */
export function toBase62(number: number): string {
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new RangeError(`toBase62 expects a non-negative safe integer, got ${number}`);
  }
  if (number === 0) return "0";

  let result = "";
  let n = number;

  while (n > 0) {
    result = BASE62_CHARS[n % 62] + result;
    n = Math.floor(n / 62);
  }

  return result;
}

/** Decodes a base62 string. Throws on empty input or characters outside the alphabet. */
export function fromBase62(base62String: string): number {
  if (base62String.length === 0) {
    throw new RangeError("fromBase62 expects a non-empty string");
  }

  let result = 0;
  for (const char of base62String) {
    const digit = BASE62_CHARS.indexOf(char);
    if (digit === -1) {
      throw new RangeError(`Invalid base62 character "${char}"`);
    }
    result = result * 62 + digit;
  }
  return result;
}
