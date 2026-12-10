import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createApp } from "../../src/app.js";
import {
  createInMemoryService,
  healthyDeps,
  TEST_BASE_URL,
  testCodec,
  testSecurity,
  BROWSER_UA,
} from "../fakes/in-memory.js";

/**
 * Drives the real Express app + tRPC stack over HTTP, with in-memory
 * storage instead of MongoDB/Redis. Fast and deterministic.
 */

const lookupPath = (shortUrl: string) =>
  `/trpc/url.getOriginalUrl?input=${encodeURIComponent(JSON.stringify({ shortUrl }))}`;

describe("HTTP API", () => {
  let app: Express;
  let ctx: ReturnType<typeof createInMemoryService>;

  const createLink = async (originalUrl = "https://example.com/landing") => {
    const res = await request(app).post("/trpc/url.create").send({ originalUrl });
    expect(res.status).toBe(200);
    return res.body.result.data as { shortUrl: string; fullUrl: string };
  };

  beforeEach(() => {
    ctx = createInMemoryService();
    app = createApp({
      urlService: ctx.service,
      links: ctx.links,
      accounts: ctx.accounts,
      analytics: ctx.analytics,
      clicks: ctx.clicks,
      moderation: ctx.moderation,
      health: healthyDeps(),
      security: testSecurity(),
    });
  });

  describe("GET /api/v1/ping", () => {
    it("returns pong for a plain GET (regression: used to require a body)", async () => {
      const res = await request(app).get("/api/v1/ping");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ message: "pong" });
    });
  });

  describe("url.create", () => {
    it("creates a short URL", async () => {
      const data = await createLink("https://example.com/landing");
      expect(data).toMatchObject({
        shortUrl: testCodec.encode(1),
        fullUrl: `${TEST_BASE_URL}/${testCodec.encode(1)}`,
        originalUrl: "https://example.com/landing",
      });
      expect(data.shortUrl).toMatch(/^[0-9a-zA-Z]{7}$/);
    });

    it.each([
      "javascript:alert(1)",
      "data:text/html,hi",
      "https://paypal.com@evil.com",
      `${TEST_BASE_URL}/1`,
      "not a url",
    ])("rejects %s with 400 BAD_REQUEST", async (originalUrl) => {
      const res = await request(app).post("/trpc/url.create").send({ originalUrl });
      expect(res.status).toBe(400);
      expect(res.body.error.data.code).toBe("BAD_REQUEST");
      expect(ctx.store.records.size).toBe(0);
    });
  });

  describe("GET /:shortUrl (redirect)", () => {
    it("redirects with 302 and no-store caching", async () => {
      const { shortUrl } = await createLink("https://example.com/landing");

      const res = await request(app).get(`/${shortUrl}`);

      expect(res.status).toBe(302);
      expect(res.headers.location).toBe("https://example.com/landing");
      expect(res.headers["cache-control"]).toBe("private, no-store");
    });

    it("counts exactly one click per redirect (regression: used to count 2)", async () => {
      const { shortUrl } = await createLink();

      for (let i = 0; i < 3; i++) {
        await request(app).get(`/${shortUrl}`).set("User-Agent", BROWSER_UA);
      }

      // Recording is fire-and-forget and the worker runs in the background:
      // run it until the events have arrived.
      await vi.waitFor(async () => {
        await ctx.flushClicks();
        expect(ctx.store.clicksOf(shortUrl)).toBe(3);
      });
    });

    it("counts clicks on the cache-miss path too", async () => {
      const { shortUrl } = await createLink();
      ctx.cache.mappings.clear();

      await request(app).get(`/${shortUrl}`).set("User-Agent", BROWSER_UA).expect(302);

      await vi.waitFor(async () => {
        await ctx.flushClicks();
        expect(ctx.store.clicksOf(shortUrl)).toBe(1);
      });
    });

    it("returns 404 JSON for an unknown code (regression: used to be 500)", async () => {
      const res = await request(app).get("/zzzzzz");
      expect(res.status).toBe(404);
      expect(res.body).toEqual({
        success: false,
        code: "NOT_FOUND",
        message: "Short URL not found",
      });
    });

    it.each(["/favicon.ico", "/robots.txt", "/a.b", "/%2e%2e"])(
      "rejects %s without touching cache or store",
      async (path) => {
        const cacheSpy = vi.spyOn(ctx.cache, "getUrlMapping");
        const storeSpy = vi.spyOn(ctx.store, "findByShortUrl");

        const res = await request(app).get(path);

        expect(res.status).toBe(404);
        expect(cacheSpy).not.toHaveBeenCalled();
        expect(storeSpy).not.toHaveBeenCalled();
      },
    );

    it("still redirects when recording the click fails", async () => {
      const { shortUrl } = await createLink();
      ctx.clickStream.failing = true;
      vi.spyOn(ctx.store, "incrementClicks").mockRejectedValue(new Error("db down"));

      const res = await request(app).get(`/${shortUrl}`);

      expect(res.status).toBe(302);
    });

    it("hides internal error details behind a generic 500", async () => {
      vi.spyOn(ctx.store, "findByShortUrl").mockRejectedValue(
        new Error("mongo exploded: password=hunter2"),
      );

      const res = await request(app).get("/abc");

      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        success: false,
        code: "INTERNAL_SERVER_ERROR",
        message: "Internal Server Error",
      });
      expect(JSON.stringify(res.body)).not.toContain("hunter2");
    });
  });

  describe("url.getOriginalUrl", () => {
    it("resolves a code without counting a click (regression)", async () => {
      const { shortUrl } = await createLink("https://example.com/landing");

      const res = await request(app).get(lookupPath(shortUrl));

      expect(res.status).toBe(200);
      expect(res.body.result.data).toEqual({
        originalUrl: "https://example.com/landing",
        shortUrl,
        status: "active",
      });
      expect(ctx.store.clicksOf(shortUrl)).toBe(0);
    });

    it("maps NotFoundError to tRPC NOT_FOUND / HTTP 404 (regression: used to be 500)", async () => {
      const res = await request(app).get(lookupPath("zzzzzz"));
      expect(res.status).toBe(404);
      expect(res.body.error.data.code).toBe("NOT_FOUND");
    });

    it("rejects a malformed code with 400", async () => {
      const res = await request(app).get(lookupPath("favicon.ico"));
      expect(res.status).toBe(400);
      expect(res.body.error.data.code).toBe("BAD_REQUEST");
    });

    it("hides internal error details behind a generic INTERNAL_SERVER_ERROR", async () => {
      vi.spyOn(ctx.store, "findByShortUrl").mockRejectedValue(
        new Error("mongo exploded: password=hunter2"),
      );

      const res = await request(app).get(lookupPath("abc"));

      expect(res.status).toBe(500);
      expect(res.body.error.data.code).toBe("INTERNAL_SERVER_ERROR");
      expect(res.body.error.message).toBe("Internal server error");
      expect(JSON.stringify(res.body)).not.toContain("hunter2");
    });
  });
});
