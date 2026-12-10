import { beforeEach, describe, expect, it, vi } from "vitest";
import { fillDays } from "../../src/services/analytics.service.js";
import { NotFoundError } from "../../src/utils/errors/app.error.js";
import { BROWSER_UA, createInMemoryService } from "../fakes/in-memory.js";

const ADMIN = { isAdmin: true } as const;

describe("fillDays", () => {
  it("returns every UTC day in [from, to) with zeros for gaps", () => {
    expect(
      fillDays(new Date("2026-03-01T12:00:00Z"), new Date("2026-03-04T08:00:00Z"), [
        { date: "2026-03-02", clicks: 5 },
      ]),
    ).toEqual([
      { date: "2026-03-01", clicks: 0 },
      { date: "2026-03-02", clicks: 5 },
      { date: "2026-03-03", clicks: 0 },
      { date: "2026-03-04", clicks: 0 },
    ]);
  });

  it("doesn't add a day when `to` is exactly midnight (exclusive end)", () => {
    const days = fillDays(new Date("2026-03-01T00:00:00Z"), new Date("2026-03-03T00:00:00Z"), []);
    expect(days.map((day) => day.date)).toEqual(["2026-03-01", "2026-03-02"]);
  });
});

describe("ClickTracker", () => {
  let ctx: ReturnType<typeof createInMemoryService>;

  beforeEach(async () => {
    ctx = createInMemoryService();
    await ctx.service.createShortUrl("https://example.com", { alias: "tracked" });
  });

  it("puts the event on the stream, not straight into the store", async () => {
    await ctx.clicks.track({ shortUrl: "tracked", userAgent: BROWSER_UA, ip: "1.2.3.4" });

    expect(ctx.clickStream.entries).toHaveLength(1);
    expect(ctx.store.clicksOf("tracked")).toBe(0);
  });

  it("counts a human click directly when the stream is down", async () => {
    ctx.clickStream.failing = true;

    await ctx.clicks.track({ shortUrl: "tracked", userAgent: BROWSER_UA });
    await ctx.clicks.track({ shortUrl: "tracked", userAgent: "curl/8.5.0" });

    expect(ctx.store.clicksOf("tracked")).toBe(1);
  });
});

describe("AnalyticsService.stats", () => {
  let ctx: ReturnType<typeof createInMemoryService>;
  const owner = { userId: "a".repeat(24), linksPerDay: 100 };

  beforeEach(async () => {
    ctx = createInMemoryService();
    await ctx.service.createShortUrl("https://example.com", { alias: "owned", owner });
  });

  const visit = (extra: Record<string, string> = {}) =>
    ctx.clicks.track({ shortUrl: "owned", userAgent: BROWSER_UA, ip: "1.2.3.4", ...extra });

  it("summarises human clicks, visitors and breakdowns; bots are counted apart", async () => {
    await visit({ referer: "https://news.example/a", country: "DE" });
    await visit({ country: "DE" });
    await visit({ ip: "5.6.7.8" });
    await ctx.clicks.track({ shortUrl: "owned", userAgent: "Twitterbot/1.0" });
    await ctx.flushClicks();

    const stats = await ctx.analytics.stats(ADMIN, "owned");

    expect(stats).toMatchObject({
      shortUrl: "owned",
      totalClicks: 3,
      clicks: 3,
      uniqueVisitors: 2,
      botClicks: 1,
      referrers: [
        { value: "direct", clicks: 2 },
        { value: "news.example", clicks: 1 },
      ],
      countries: [
        { value: "DE", clicks: 2 },
        { value: "unknown", clicks: 1 },
      ],
      devices: [{ value: "desktop", clicks: 3 }],
    });
    expect(stats.timeseries).toHaveLength(31);
    expect(stats.timeseries.at(-1)?.clicks).toBe(3);
  });

  it("defaults to the last 30 days and respects an explicit range", async () => {
    await visit();
    await ctx.flushClicks();

    const lastYear = await ctx.analytics.stats(ADMIN, "owned", {
      from: new Date("2025-01-01T00:00:00Z"),
      to: new Date("2025-01-08T00:00:00Z"),
    });

    expect(lastYear.clicks).toBe(0);
    expect(lastYear.timeseries).toHaveLength(7);
    expect(lastYear.totalClicks).toBe(1);
  });

  it("lets the owner see stats and answers 404 to anyone else", async () => {
    await expect(
      ctx.analytics.stats({ userId: owner.userId, isAdmin: false }, "owned"),
    ).resolves.toMatchObject({ shortUrl: "owned" });
    await expect(
      ctx.analytics.stats({ userId: "b".repeat(24), isAdmin: false }, "owned"),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("answers 404 for an unknown link without aggregating", async () => {
    const spy = vi.spyOn(ctx.clickSink, "aggregate");
    await expect(ctx.analytics.stats(ADMIN, "missing")).rejects.toBeInstanceOf(NotFoundError);
    expect(spy).not.toHaveBeenCalled();
  });
});
