import { describe, expect, it } from "vitest";
import { fromBase62, toBase62 } from "../../src/utils/base62.js";

describe("base62", () => {
  it.each([
    [0, "0"],
    [9, "9"],
    [10, "a"],
    [35, "z"],
    [36, "A"],
    [61, "Z"],
    [62, "10"],
    [3843, "ZZ"], // 62^2 - 1
    [3844, "100"], // 62^2
  ])("encodes %i as %s", (input, expected) => {
    expect(toBase62(input)).toBe(expected);
  });

  it("round-trips across a wide range of ids", () => {
    for (const n of [1, 62, 999, 123_456_789, 56_800_235_583, Number.MAX_SAFE_INTEGER]) {
      expect(fromBase62(toBase62(n))).toBe(n);
    }
  });

  it("6 characters cover ~56.8 billion ids", () => {
    expect(toBase62(62 ** 6 - 1)).toHaveLength(6);
    expect(toBase62(62 ** 6)).toHaveLength(7);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid id %s", (n) => {
    expect(() => toBase62(n)).toThrow(RangeError);
  });

  it.each(["", "abc-1", "ab.c", "çaa"])("rejects invalid code %j", (code) => {
    expect(() => fromBase62(code)).toThrow(RangeError);
  });
});
