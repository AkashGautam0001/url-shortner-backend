import { beforeEach, describe, expect, it, vi } from "vitest";
import { NotFoundError, ServiceUnavailableError } from "../../src/utils/errors/app.error.js";
import { fromBase62 } from "../../src/utils/base62.js";
import { createInMemoryService, TEST_BASE_URL } from "../fakes/in-memory.js";

describe("UrlService", () => {
  let ctx: ReturnType<typeof createInMemoryService>;

  beforeEach(() => {
    ctx = createInMemoryService();
  });

  describe("createShortUrl", () => {
    it("allocates sequential base62 codes and builds the full URL", async () => {
      const first = await ctx.service.createShortUrl("https://example.com/1");
      const second = await ctx.service.createShortUrl("https://example.com/2");

      expect(first.shortUrl).toBe("1");
      expect(second.shortUrl).toBe("2");
      expect(first.fullUrl).toBe(`${TEST_BASE_URL}/1`);
      expect(first.originalUrl).toBe("https://example.com/1");
    });

    it("persists the link and warms the cache", async () => {
      const { shortUrl } = await ctx.service.createShortUrl("https://example.com");

      expect(ctx.store.records.get(shortUrl)?.originalUrl).toBe("https://example.com");
      expect(ctx.cache.mappings.get(shortUrl)?.originalUrl).toBe("https://example.com");
    });
  });

  describe("getOriginalUrl", () => {
    it("serves a cache hit without querying the store", async () => {
      ctx.cache.mappings.set("abc", {
        originalUrl: "https://cached.example",
        shortUrl: "abc",
        status: "active",
      });
      const findSpy = vi.spyOn(ctx.store, "findByShortUrl");

      await expect(ctx.service.getOriginalUrl("abc")).resolves.toEqual({
        originalUrl: "https://cached.example",
        shortUrl: "abc",
        status: "active",
      });
      expect(findSpy).not.toHaveBeenCalled();
    });

    it("falls back to the store on a cache miss and fills the cache", async () => {
      const { shortUrl } = await ctx.service.createShortUrl("https://example.com");
      ctx.cache.mappings.clear();

      await expect(ctx.service.getOriginalUrl(shortUrl)).resolves.toEqual({
        originalUrl: "https://example.com",
        shortUrl,
        status: "active",
      });
      expect(ctx.cache.mappings.get(shortUrl)?.originalUrl).toBe("https://example.com");
    });

    it("throws NotFoundError for an unknown code", async () => {
      await expect(ctx.service.getOriginalUrl("nope")).rejects.toBeInstanceOf(NotFoundError);
    });

    it("never counts a click (regression: lookups used to increment clicks)", async () => {
      const { shortUrl } = await ctx.service.createShortUrl("https://example.com");
      const incSpy = vi.spyOn(ctx.store, "incrementClicks");

      await ctx.service.getOriginalUrl(shortUrl); // cache hit
      ctx.cache.mappings.clear();
      await ctx.service.getOriginalUrl(shortUrl); // cache miss

      expect(incSpy).not.toHaveBeenCalled();
      expect(ctx.store.clicksOf(shortUrl)).toBe(0);
    });
  });

  describe("recordClick", () => {
    it("increments exactly once per call", async () => {
      const { shortUrl } = await ctx.service.createShortUrl("https://example.com");

      await ctx.service.recordClick(shortUrl);
      await ctx.service.recordClick(shortUrl);

      expect(ctx.store.clicksOf(shortUrl)).toBe(2);
    });
  });
});

describe("UrlService resilience", () => {
  let ctx: ReturnType<typeof createInMemoryService>;

  beforeEach(() => {
    ctx = createInMemoryService();
  });

  it("falls back to the store when the cache read fails", async () => {
    const { shortUrl } = await ctx.service.createShortUrl("https://example.com");
    vi.spyOn(ctx.cache, "getUrlMapping").mockRejectedValue(new Error("redis down"));

    await expect(ctx.service.getOriginalUrl(shortUrl)).resolves.toEqual({
      originalUrl: "https://example.com",
      shortUrl,
      status: "active",
    });
  });

  it("still resolves when refilling the cache fails", async () => {
    const { shortUrl } = await ctx.service.createShortUrl("https://example.com");
    ctx.cache.mappings.clear();
    vi.spyOn(ctx.cache, "setUrlMapping").mockRejectedValue(new Error("redis down"));

    await expect(ctx.service.getOriginalUrl(shortUrl)).resolves.toMatchObject({
      originalUrl: "https://example.com",
    });
  });

  it("still creates the link when warming the cache fails", async () => {
    vi.spyOn(ctx.cache, "setUrlMapping").mockRejectedValue(new Error("redis down"));

    const { shortUrl } = await ctx.service.createShortUrl("https://example.com");

    expect(ctx.store.records.has(shortUrl)).toBe(true);
  });

  it("fails creation with a retryable 503 when the counter is unavailable", async () => {
    vi.spyOn(ctx.cache, "getNextId").mockRejectedValue(new Error("redis down"));

    const error = await ctx.service.createShortUrl("https://example.com").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(ctx.store.records.size).toBe(0);
  });

  it.each(["health", "ready", "metrics"])(
    "skips the reserved code %s and uses the next id",
    async (reserved) => {
      ctx.cache.counter = fromBase62(reserved) - 1;

      const { shortUrl } = await ctx.service.createShortUrl("https://example.com");

      expect(shortUrl).not.toBe(reserved);
      expect(fromBase62(shortUrl)).toBe(fromBase62(reserved) + 1);
    },
  );
});
