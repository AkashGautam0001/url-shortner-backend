import { createHmac } from "node:crypto";
import { fromBase62, toBase62 } from "../utils/base62.js";

/** Every generated code has exactly this many base62 characters. */
export const CODE_LENGTH = 7;

/** Number of distinct generated codes: 62^7 ≈ 3.5 trillion. */
export const CODE_SPACE = 62 ** CODE_LENGTH;

// The Feistel network works on 42-bit values (two 21-bit halves): the
// smallest even bit width that covers CODE_SPACE (2^42 ≈ 4.4 trillion).
const HALF_BITS = 21;
const HALF = 2 ** HALF_BITS;
const MASK = HALF - 1;
const ROUNDS = 8;

/** Turns sequential ids into short codes and back. */
export interface ShortCodeEncoder {
  encode(id: number): string;
}

/**
 * Keyed, reversible shuffle of the id space ("format-preserving encryption").
 *
 * - Bijective: every id in [0, CODE_SPACE) maps to a different 7-character
 *   code, so codes never collide, with no lookup and no retry.
 * - Unpredictable without the secret: ids 1, 2, 3 become unrelated codes, so
 *   links can't be enumerated by counting.
 *
 * How: an 8-round Feistel network whose round function is HMAC-SHA256 with
 * the secret. A Feistel network is a permutation whatever the round function,
 * so uniqueness doesn't depend on the hash. It permutes 2^42 values, which is
 * more than CODE_SPACE; results >= CODE_SPACE are fed through again ("cycle
 * walking") until they land inside, which keeps it a permutation of exactly
 * [0, CODE_SPACE). On average that takes 1.25 passes.
 *
 * Not encryption of anything secret: it only hides the order. The secret
 * must never change once codes exist (see docs).
 */
export class ShortCodeCodec implements ShortCodeEncoder {
  constructor(private readonly secret: string) {}

  encode(id: number): string {
    if (!Number.isSafeInteger(id) || id < 0 || id >= CODE_SPACE) {
      throw new RangeError(`Short code id out of range: ${id}`);
    }
    let value = this.permute(id);
    while (value >= CODE_SPACE) value = this.permute(value);
    return toBase62(value).padStart(CODE_LENGTH, "0");
  }

  /** Inverse of encode; null for anything that isn't a generated code. */
  decode(code: string): number | null {
    if (code.length !== CODE_LENGTH) return null;
    let value: number;
    try {
      value = fromBase62(code);
    } catch {
      return null;
    }
    if (value >= CODE_SPACE) return null;
    value = this.unpermute(value);
    while (value >= CODE_SPACE) value = this.unpermute(value);
    return value;
  }

  private round(round: number, half: number): number {
    const digest = createHmac("sha256", this.secret).update(`${round}:${half}`).digest();
    return digest.readUInt32BE(0) & MASK;
  }

  private permute(value: number): number {
    let left = Math.floor(value / HALF);
    let right = value % HALF;
    for (let i = 0; i < ROUNDS; i++) {
      [left, right] = [right, (left ^ this.round(i, right)) & MASK];
    }
    return left * HALF + right;
  }

  private unpermute(value: number): number {
    let left = Math.floor(value / HALF);
    let right = value % HALF;
    for (let i = ROUNDS - 1; i >= 0; i--) {
      [left, right] = [(right ^ this.round(i, left)) & MASK, left];
    }
    return left * HALF + right;
  }
}
