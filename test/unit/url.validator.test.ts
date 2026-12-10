import { describe, expect, it } from "vitest";
import {
  aliasSchema,
  createUrlSchema,
  MAX_URL_LENGTH,
  originalUrlSchema,
  shortCodeSchema,
} from "../../src/validators/url.validator.js";

// BASE_URL is https://sho.rt in tests (see vitest.config.ts).

describe("originalUrlSchema", () => {
  it.each([
    "https://example.com",
    "http://example.com/path?q=1#section",
    "https://sub.example.co.uk:8443/a/b",
    "https://example.com/" + "a".repeat(MAX_URL_LENGTH - 20),
  ])("accepts %s", (url) => {
    expect(originalUrlSchema.safeParse(url).success).toBe(true);
  });

  it("trims surrounding whitespace", () => {
    expect(originalUrlSchema.parse("  https://example.com  ")).toBe("https://example.com");
  });

  it.each([
    ["javascript: scheme (XSS)", "javascript:alert(1)"],
    ["data: scheme", "data:text/html,<script>alert(1)</script>"],
    ["file: scheme", "file:///etc/passwd"],
    ["ftp: scheme", "ftp://example.com/file"],
    ["mailto: scheme", "mailto:a@example.com"],
    ["credentials phishing trick", "https://paypal.com@evil.com"],
    ["user:password in URL", "https://user:pass@example.com"],
    ["link to the shortener itself", "https://sho.rt/abc"],
    ["link to the shortener itself (case-insensitive)", "https://SHO.RT/abc"],
    ["not a URL", "not a url"],
    ["empty string", ""],
    ["too long", "https://example.com/" + "a".repeat(MAX_URL_LENGTH)],
  ])("rejects %s", (_label, url) => {
    expect(originalUrlSchema.safeParse(url).success).toBe(false);
  });
});

describe("shortCodeSchema", () => {
  it.each(["1", "abc", "aZ09xY7", "launch-2027", "my_link", "Z".repeat(32)])(
    "accepts %s (legacy codes, generated codes and aliases)",
    (code) => {
      expect(shortCodeSchema.safeParse(code).success).toBe(true);
    },
  );

  it.each(["", "favicon.ico", "robots.txt", "../etc", "a b", "a%20b", "Z".repeat(33)])(
    "rejects %j",
    (code) => {
      expect(shortCodeSchema.safeParse(code).success).toBe(false);
    },
  );
});

describe("aliasSchema", () => {
  it.each(["abc", "launch-2027", "Spring_Sale", "a1b", "x".repeat(32)])("accepts %s", (alias) => {
    expect(aliasSchema.safeParse(alias).success).toBe(true);
  });

  it.each([
    ["too short", "ab"],
    ["too long", "x".repeat(33)],
    ["leading dash", "-promo"],
    ["trailing underscore", "promo_"],
    ["dot", "promo.html"],
    ["slash", "a/b"],
    ["space", "my promo"],
    ["unicode", "café"],
  ])("rejects an alias with %s", (_label, alias) => {
    expect(aliasSchema.safeParse(alias).success).toBe(false);
  });

  it("is optional on create", () => {
    expect(createUrlSchema.safeParse({ originalUrl: "https://example.com" }).success).toBe(true);
    expect(
      createUrlSchema.safeParse({ originalUrl: "https://example.com", alias: "x" }).success,
    ).toBe(false);
  });
});
