import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createApp } from "../../src/app.js";
import {
  BROWSER_UA,
  createInMemoryService,
  healthyDeps,
  testSecurity,
} from "../fakes/in-memory.js";

const ADMIN_TOKEN = "test-admin-token-0123456789abcdef0123";

const statsPath = (input: unknown) =>
  `/trpc/links.stats?input=${encodeURIComponent(JSON.stringify(input))}`;

describe("Click analytics over HTTP", () => {
  let app: Express;
  let ctx: ReturnType<typeof createInMemoryService>;
  let shortUrl: string;

  const build = (geoCountryHeader?: string) => {
    app = createApp({
      urlService: ctx.service,
      links: ctx.links,
      accounts: ctx.accounts,
      analytics: ctx.analytics,
      clicks: ctx.clicks,
      geoCountryHeader,
      moderation: ctx.moderation,
      adminToken: ADMIN_TOKEN,
      health: healthyDeps(),
      security: testSecurity(),
    });
  };

  /** Lets the fire-and-forget recording settle, then runs the worker. */
  const settle = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await ctx.flushClicks();
  };

  const stats = async (input: Record<string, unknown> = {}, key = ADMIN_TOKEN) =>
    request(app)
      .get(statsPath({ shortUrl, ...input }))
      .set("Authorization", `Bearer ${key}`);

  beforeEach(async () => {
    ctx = createInMemoryService();
    build("cf-ipcountry");
    shortUrl = (await ctx.service.createShortUrl("https://example.com/landing")).shortUrl;
  });

  describe("what counts as a click", () => {
    it("counts a browser visit", async () => {
      await request(app).get(`/${shortUrl}`).set("User-Agent", BROWSER_UA).expect(302);
      await settle();
      expect(ctx.store.clicksOf(shortUrl)).toBe(1);
    });

    it("redirects link-preview bots but doesn't count them", async () => {
      await request(app)
        .get(`/${shortUrl}`)
        .set("User-Agent", "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)")
        .expect(302);
      await settle();

      expect(ctx.store.clicksOf(shortUrl)).toBe(0);
      expect((await stats()).body.result.data.botClicks).toBe(1);
    });

    it.each([
      ["Sec-Purpose: prefetch", { "Sec-Purpose": "prefetch" }],
      ["Sec-Purpose: prefetch;prerender", { "Sec-Purpose": "prefetch;prerender" }],
      ["Purpose: prefetch", { Purpose: "prefetch" }],
    ])("records nothing for a %s request", async (_name, headers) => {
      await request(app)
        .get(`/${shortUrl}`)
        .set({ "User-Agent": BROWSER_UA, ...headers })
        .expect(302);
      await settle();

      expect(ctx.clickStream.entries).toHaveLength(0);
      expect(ctx.clickSink.events.size).toBe(0);
    });

    it("records nothing for a HEAD request", async () => {
      await request(app).head(`/${shortUrl}`).set("User-Agent", BROWSER_UA).expect(302);
      await settle();
      expect(ctx.clickSink.events.size).toBe(0);
    });
  });

  describe("country header", () => {
    it("reads the country from the configured header only", async () => {
      await request(app)
        .get(`/${shortUrl}`)
        .set({ "User-Agent": BROWSER_UA, "CF-IPCountry": "jp" })
        .expect(302);

      build(undefined);
      await request(app)
        .get(`/${shortUrl}`)
        .set({ "User-Agent": BROWSER_UA, "CF-IPCountry": "jp", "X-Forwarded-For": "1.1.1.1" })
        .expect(302);
      await settle();

      build("cf-ipcountry");
      expect((await stats()).body.result.data.countries).toEqual([
        { value: "JP", clicks: 1 },
        { value: "unknown", clicks: 1 },
      ]);
    });
  });

  describe("links.stats", () => {
    it("returns the summary", async () => {
      await request(app)
        .get(`/${shortUrl}`)
        .set({ "User-Agent": BROWSER_UA, Referer: "https://www.reddit.com/r/x" })
        .expect(302);
      await settle();

      const res = await stats();
      expect(res.status).toBe(200);
      expect(res.body.result.data).toMatchObject({
        shortUrl,
        totalClicks: 1,
        clicks: 1,
        uniqueVisitors: 1,
        botClicks: 0,
        referrers: [{ value: "reddit.com", clicks: 1 }],
        browsers: [{ value: "Chrome", clicks: 1 }],
      });
    });

    it("requires a key and hides other users' links", async () => {
      expect((await request(app).get(statsPath({ shortUrl }))).status).toBe(401);

      const created = await request(app)
        .post("/trpc/admin.createUser")
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
        .send({ email: "ada@example.com" });
      const key = created.body.result.data.apiKey.apiKey as string;

      // The link is anonymous, so it isn't Ada's.
      expect((await stats({}, key)).status).toBe(404);
    });

    it.each([
      ["from after to", { from: "2026-03-10T00:00:00Z", to: "2026-03-01T00:00:00Z" }],
      ["a range over 366 days", { from: "2024-01-01T00:00:00Z", to: "2026-01-01T00:00:00Z" }],
      ["a date without timezone", { from: "2026-03-01T00:00:00" }],
    ])("rejects %s with 400", async (_name, range) => {
      expect((await stats(range)).status).toBe(400);
    });

    it("accepts an explicit range and fills every day", async () => {
      const res = await stats({ from: "2026-03-01T00:00:00Z", to: "2026-03-08T00:00:00Z" });
      expect(res.status).toBe(200);
      expect(res.body.result.data.timeseries).toHaveLength(7);
    });
  });
});
