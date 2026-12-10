import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AliasTakenError,
  NotFoundError,
  ServiceUnavailableError,
} from "../../src/utils/errors/app.error.js";
import { createInMemoryService, TEST_BASE_URL, testCodec } from "../fakes/in-memory.js";

describe("UrlService", () => {
  let ctx: ReturnType<typeof createInMemoryService>;

  beforeEach(() => {
    ctx = createInMemoryService();
  });

  describe("createShortUrl", () => {
    it("turns sequential ids into non-sequential 7-character codes", async () => {
      const first = await ctx.service.createShortUrl("https://example.com/1");
      const second = await ctx.service.createShortUrl("https://example.com/2");

      expect(first.shortUrl).toBe(testCodec.encode(1));
      expect(second.shortUrl).toBe(testCodec.encode(2));
      expect(first.shortUrl).toMatch(/^[0-9a-zA-Z]{7}$/);
      expect(first.fullUrl).toBe(`${TEST_BASE_URL}/${first.shortUrl}`);
      expect(first.originalUrl).toBe("https://example.com/1");
    });

    it("stores the counter id with generated codes", async () => {
      const { shortUrl } = await ctx.service.createShortUrl("https://example.com");
      expect(ctx.store.records.get(shortUrl)?.seq).toBe(1);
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
    vi.spyOn(ctx.counter, "reserve").mockRejectedValue(new Error("redis down"));

    const error = await ctx.service.createShortUrl("https://example.com").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(ctx.store.records.size).toBe(0);
  });

  it("keeps creating links from its reserved block while the counter is down", async () => {
    const blocky = createInMemoryService({ idBlockSize: 3 });
    await blocky.service.createShortUrl("https://example.com/1"); // reserves ids 1-3
    vi.spyOn(blocky.counter, "reserve").mockRejectedValue(new Error("redis down"));

    await blocky.service.createShortUrl("https://example.com/2");
    await blocky.service.createShortUrl("https://example.com/3");
    await expect(blocky.service.createShortUrl("https://example.com/4")).rejects.toBeInstanceOf(
      ServiceUnavailableError,
    );
  });

  it("skips generated codes that collide with a reserved route", async () => {
    const codes = { encode: (id: number) => (id === 1 ? "metrics" : `code${id}xx`) };
    const custom = createInMemoryService({ codes });

    const { shortUrl } = await custom.service.createShortUrl("https://example.com");

    expect(shortUrl).toBe("code2xx");
  });
});

describe("UrlService counter recovery", () => {
  it("recovers when Redis lost the counter and re-issues an existing id", async () => {
    const ctx = createInMemoryService();
    const a = await ctx.service.createShortUrl("https://example.com/a");
    const b = await ctx.service.createShortUrl("https://example.com/b");
    ctx.counter.value = 0; // Redis flushed / failed over without persistence

    const c = await ctx.service.createShortUrl("https://example.com/c");

    expect(c.shortUrl).toBe(testCodec.encode(3));
    expect(new Set([a.shortUrl, b.shortUrl, c.shortUrl]).size).toBe(3);
    expect(ctx.store.records.get(a.shortUrl)?.originalUrl).toBe("https://example.com/a");
    expect(ctx.counter.value).toBe(3);
  });

  it("recoverIdCounter raises the counter to the highest stored id, never lowers it", async () => {
    const ctx = createInMemoryService();
    await ctx.service.createShortUrl("https://example.com/a");
    await ctx.service.createShortUrl("https://example.com/b");

    ctx.counter.value = 0;
    await expect(ctx.service.recoverIdCounter()).resolves.toBe(2);
    expect(ctx.counter.value).toBe(2);

    ctx.counter.value = 50;
    await ctx.service.recoverIdCounter();
    expect(ctx.counter.value).toBe(50);
  });

  it("gives up with a 503 after repeated collisions instead of looping forever", async () => {
    const ctx = createInMemoryService({ codes: { encode: () => "same123" } });
    await ctx.service.createShortUrl("https://example.com/a");

    await expect(ctx.service.createShortUrl("https://example.com/b")).rejects.toBeInstanceOf(
      ServiceUnavailableError,
    );
  });
});

describe("UrlService custom aliases", () => {
  let ctx: ReturnType<typeof createInMemoryService>;

  beforeEach(() => {
    ctx = createInMemoryService();
  });

  it("creates a link with the alias as its code, without using a counter id", async () => {
    const link = await ctx.service.createShortUrl("https://example.com", { alias: "launch-2027" });

    expect(link.shortUrl).toBe("launch-2027");
    expect(link.fullUrl).toBe(`${TEST_BASE_URL}/launch-2027`);
    expect(ctx.counter.reserveCalls).toBe(0);
    expect(ctx.store.records.get("launch-2027")?.seq).toBeUndefined();
    await expect(ctx.service.getOriginalUrl("launch-2027")).resolves.toMatchObject({
      originalUrl: "https://example.com",
    });
  });

  it("rejects an alias that is taken", async () => {
    await ctx.service.createShortUrl("https://example.com/a", { alias: "promo" });
    await expect(
      ctx.service.createShortUrl("https://example.com/b", { alias: "promo" }),
    ).rejects.toBeInstanceOf(AliasTakenError);
    expect(ctx.store.records.get("promo")?.originalUrl).toBe("https://example.com/a");
  });

  it.each(["health", "READY", "Admin", "trpc"])(
    "rejects the reserved alias %s (case-insensitive)",
    async (alias) => {
      await expect(
        ctx.service.createShortUrl("https://example.com", { alias: alias }),
      ).rejects.toBeInstanceOf(AliasTakenError);
    },
  );

  it("runs the safety checks before taking the alias", async () => {
    await expect(
      ctx.service.createShortUrl("http://127.0.0.1/", { alias: "my-alias" }),
    ).rejects.toMatchObject({ code: "UNSAFE_URL" });
    expect(ctx.store.records.has("my-alias")).toBe(false);
  });

  it("a generated code that an alias already took is skipped", async () => {
    await ctx.service.createShortUrl("https://example.com/alias", { alias: testCodec.encode(1) });

    const generated = await ctx.service.createShortUrl("https://example.com/generated");

    expect(generated.shortUrl).toBe(testCodec.encode(2));
  });
});
