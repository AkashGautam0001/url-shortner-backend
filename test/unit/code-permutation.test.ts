import { describe, expect, it } from "vitest";
import { CODE_LENGTH, CODE_SPACE, ShortCodeCodec } from "../../src/shortcode/code-permutation.js";

const codec = new ShortCodeCodec("unit-test-secret-0123456789abcdef0123");

describe("ShortCodeCodec", () => {
  it("covers 62^7 ids", () => {
    expect(CODE_SPACE).toBe(3_521_614_606_208);
  });

  it("always produces exactly 7 base62 characters", () => {
    for (const id of [0, 1, 2, 61, 62, 1_000_000, CODE_SPACE - 1]) {
      expect(codec.encode(id)).toMatch(/^[0-9a-zA-Z]{7}$/);
    }
  });

  it("never gives two ids the same code (bijection)", () => {
    const codes = new Set<string>();
    for (let id = 0; id < 20_000; id++) codes.add(codec.encode(id));
    expect(codes.size).toBe(20_000);
  });

  it("is reversible", () => {
    for (const id of [0, 1, 42, 999_999, 123_456_789_012, CODE_SPACE - 1]) {
      expect(codec.decode(codec.encode(id))).toBe(id);
    }
  });

  it("is deterministic for the same secret", () => {
    const again = new ShortCodeCodec("unit-test-secret-0123456789abcdef0123");
    expect(again.encode(12_345)).toBe(codec.encode(12_345));
  });

  it("gives completely different codes with another secret", () => {
    const other = new ShortCodeCodec("another-secret-0123456789abcdef012345");
    const ids = Array.from({ length: 100 }, (_, i) => i + 1);
    const same = ids.filter((id) => other.encode(id) === codec.encode(id));
    expect(same).toHaveLength(0);
  });

  it("hides the order: consecutive ids don't give neighbouring or sorted codes", () => {
    const codes = Array.from({ length: 100 }, (_, i) => codec.encode(i + 1));
    const sorted = [...codes].sort();
    expect(codes).not.toEqual(sorted);

    // Neighbouring ids should differ in most characters, not just the last one.
    const differingChars = (a: string, b: string) =>
      [...a].filter((char, i) => char !== b[i]).length;
    const average =
      codes.slice(1).reduce((sum, code, i) => sum + differingChars(code, codes[i]), 0) /
      (codes.length - 1);
    expect(average).toBeGreaterThan(5);
  });

  it.each([-1, 1.5, CODE_SPACE, Number.NaN])("rejects id %s", (id) => {
    expect(() => codec.encode(id)).toThrow(RangeError);
  });

  it.each(["", "abc", "abcdefgh", "abc-efg"])("decodes %j to null", (code) => {
    expect(codec.decode(code)).toBeNull();
  });

  it("decodes any 7-character base62 string to the id that encodes back to it", () => {
    for (const code of ["0000000", "ZZZZZZZ", "launch1"]) {
      const id = codec.decode(code);
      expect(id).toEqual(expect.any(Number));
      expect(codec.encode(id!)).toBe(code);
    }
  });

  it(`has length ${CODE_LENGTH} even for ids whose shuffled value is small`, () => {
    // Small shuffled values are left-padded with "0".
    const codes = Array.from({ length: 5_000 }, (_, i) => codec.encode(i));
    expect(codes.every((code) => code.length === CODE_LENGTH)).toBe(true);
  });
});
