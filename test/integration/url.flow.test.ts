import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createApp, type SecurityOptions } from "../../src/app.js";
import { connectDB, disconnectDB, pingDB } from "../../src/config/db.config.js";
import {
  closeRedis,
  createRedisRateLimitStore,
  initRedis,
  pingRedis,
  redisClient,
} from "../../src/config/redis.js";
import { Url } from "../../src/models/url.model.js";
import { AccountRepository } from "../../src/repositories/account.repository.js";
import { RedisDailyQuota } from "../../src/repositories/quota.repository.js";
import {
  CLICK_GROUP,
  CLICK_STREAM_KEY,
  RedisClickStream,
} from "../../src/repositories/click-stream.repository.js";
import { ClickRepository } from "../../src/repositories/click.repository.js";
import { Click } from "../../src/models/click.model.js";
import { AnalyticsService, ClickTracker } from "../../src/services/analytics.service.js";
import { createClickWorker } from "../../src/jobs/click-worker.js";
import { decodeClick } from "../../src/analytics/click-event.js";
import { ApiKey, User } from "../../src/models/account.model.js";
import { AccountService } from "../../src/services/account.service.js";
import { AbuseReport, BlockedDomain } from "../../src/models/moderation.model.js";
import { CacheRepository } from "../../src/repositories/cache.repository.js";
import { RedisIdCounter } from "../../src/repositories/counter.repository.js";
import { ShortCodeCodec } from "../../src/shortcode/code-permutation.js";
import { BlockIdAllocator } from "../../src/shortcode/id-allocator.js";
import { ModerationRepository } from "../../src/repositories/moderation.repository.js";
import { UrlRepository } from "../../src/repositories/url.repository.js";
import { ModerationService } from "../../src/services/moderation.service.js";
import { UrlSafetyService } from "../../src/services/safety.service.js";
import { UrlService } from "../../src/services/url.service.js";
import { LinkService } from "../../src/services/link.service.js";

/**
 * End-to-end flow against real MongoDB and Redis (Testcontainers):
 * the same wiring as server.ts, minus app.listen().
 */

/** Same wiring as server.ts. Built after Redis connects (the rate-limit store needs it). */
const ADMIN_TOKEN = "integration-admin-token-0123456789abcdef";
const COUNTER_KEY = "test:counter"; // REDIS_COUNTER_KEY in setup-env.ts
const codec = new ShortCodeCodec("integration-short-code-secret-0123456789");

const buildService = (idBlockSize = 1) =>
  new UrlService({
    store: new UrlRepository(),
    cache: new CacheRepository(),
    safety: new UrlSafetyService(new ModerationRepository(), null),
    ids: new BlockIdAllocator(new RedisIdCounter(), idBlockSize),
    codes: codec,
    quota: new RedisDailyQuota(),
  });

const BROWSER_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

const clickStream = new RedisClickStream({ maxLength: 10_000, consumer: "integration" });
const clickRepository = new ClickRepository();
const clickWorker = createClickWorker({
  source: clickStream,
  sink: clickRepository,
  batchSize: 100,
});
/** What the background worker does: move everything in the stream into MongoDB. */
const flushClicks = async () => {
  while ((await clickWorker.processBatch()) > 0);
};

const buildApp = (
  rateLimits: SecurityOptions["rateLimits"],
  { trustProxy = 0, idBlockSize = 1 } = {},
) => {
  const cache = new CacheRepository();
  const moderationRepository = new ModerationRepository();
  return createApp({
    urlService: buildService(idBlockSize),
    links: new LinkService(
      new UrlRepository(),
      cache,
      new UrlSafetyService(moderationRepository, null),
    ),
    accounts: new AccountService(new AccountRepository()),
    analytics: new AnalyticsService(new UrlRepository(), clickRepository),
    clicks: new ClickTracker(clickStream, new UrlRepository(), "integration-ip-hash-secret"),
    geoCountryHeader: "cf-ipcountry",
    moderation: new ModerationService(moderationRepository, cache, null, {
      reportsToFlag: 2,
      ipHashSecret: "integration-ip-hash-secret",
    }),
    adminToken: ADMIN_TOKEN,
    dailyLinkQuota: 3,
    health: {
      checks: { mongodb: pingDB },
      optionalChecks: { redis: pingRedis },
      isShuttingDown: () => false,
    },
    security: {
      trustProxy,
      corsOrigins: [],
      rateLimits,
      rateLimitStore: createRedisRateLimitStore,
    },
  });
};

let app: Express;

const clicksOf = async (shortUrl: string) => (await Url.findOne({ shortUrl }).lean())?.clicks ?? 0;

const createLink = async (originalUrl = "https://example.com/landing") => {
  const res = await request(app).post("/trpc/url.create").send({ originalUrl });
  expect(res.status).toBe(200);
  return res.body.result.data as { shortUrl: string };
};

describe("URL flow (MongoDB + Redis)", () => {
  beforeAll(async () => {
    await connectDB();
    await initRedis();
    await Promise.all([
      Url.syncIndexes(),
      BlockedDomain.syncIndexes(),
      AbuseReport.syncIndexes(),
      User.syncIndexes(),
      Click.syncIndexes(),
      ApiKey.syncIndexes(),
    ]);
    app = buildApp({ createPerMinute: 1_000, apiPerMinute: 1_000, redirectPerMinute: 1_000 });
  });

  afterAll(async () => {
    await disconnectDB();
    await closeRedis();
  });

  beforeEach(async () => {
    await Promise.all([
      Url.deleteMany({}),
      BlockedDomain.deleteMany({}),
      AbuseReport.deleteMany({}),
      User.deleteMany({}),
      Click.deleteMany({}),
      ApiKey.deleteMany({}),
    ]);
    await redisClient.flushDb();
  });

  it("persists the link in MongoDB and caches it in Redis for 24h", async () => {
    const { shortUrl } = await createLink("https://example.com/landing");

    const doc = await Url.findOne({ shortUrl }).lean();
    expect(doc).toMatchObject({ originalUrl: "https://example.com/landing", clicks: 0 });

    expect(JSON.parse((await redisClient.get(`url:${shortUrl}`))!)).toEqual({
      u: "https://example.com/landing",
      s: "active",
    });
    const ttl = await redisClient.ttl(`url:${shortUrl}`);
    expect(ttl).toBeGreaterThan(86_000);
    expect(ttl).toBeLessThanOrEqual(86_400);
  });

  it("allocates ids from the Redis counter and shuffles them into 7-character codes", async () => {
    const a = await createLink("https://example.com/a");
    const b = await createLink("https://example.com/b");
    expect([a.shortUrl, b.shortUrl]).toEqual([codec.encode(1), codec.encode(2)]);
    expect(await redisClient.get(COUNTER_KEY)).toBe("2");
    expect((await Url.findOne({ shortUrl: b.shortUrl }).lean())?.seq).toBe(2);
  });

  it("reserves ids in blocks, so most creates don't touch the counter", async () => {
    const blockApp = buildApp(
      { createPerMinute: 1_000, apiPerMinute: 1_000, redirectPerMinute: 1_000 },
      { idBlockSize: 10 },
    );
    for (let i = 0; i < 3; i++) {
      await request(blockApp)
        .post("/trpc/url.create")
        .send({ originalUrl: `https://example.com/${i}` })
        .expect(200);
    }
    expect(await redisClient.get(COUNTER_KEY)).toBe("10");
  });

  describe("counter recovery", () => {
    it("recovers when Redis loses the counter, without overwriting existing links", async () => {
      const a = await createLink("https://example.com/a");
      const b = await createLink("https://example.com/b");
      await redisClient.del(COUNTER_KEY); // flush / failover without persistence

      const c = await createLink("https://example.com/c");

      expect(c.shortUrl).toBe(codec.encode(3));
      expect(await redisClient.get(COUNTER_KEY)).toBe("3");
      for (const [code, url] of [
        [a.shortUrl, "https://example.com/a"],
        [b.shortUrl, "https://example.com/b"],
      ]) {
        const res = await request(app).get(`/${code}`);
        expect(res.headers.location).toBe(url);
      }
    });

    it("startup recovery raises the counter to the highest stored id", async () => {
      await createLink("https://example.com/a");
      await createLink("https://example.com/b");
      await redisClient.del(COUNTER_KEY);

      await expect(buildService().recoverIdCounter()).resolves.toBe(2);
      expect(await redisClient.get(COUNTER_KEY)).toBe("2");
    });

    it("never lowers the counter (atomic Lua compare-and-set)", async () => {
      const counter = new RedisIdCounter();
      await redisClient.set(COUNTER_KEY, "500");
      await counter.ensureAtLeast(42);
      expect(await redisClient.get(COUNTER_KEY)).toBe("500");
      await counter.ensureAtLeast(3_521_614_606_207);
      expect(await redisClient.get(COUNTER_KEY)).toBe("3521614606207");
    });
  });

  describe("link lifecycle", () => {
    const manage = (procedure: string, input: unknown) =>
      request(app)
        .post(`/trpc/links.${procedure}`)
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
        .send(input as object);
    const list = (input: unknown) =>
      request(app)
        .get(`/trpc/links.list?input=${encodeURIComponent(JSON.stringify(input))}`)
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`);

    it("pages with an opaque _id cursor, newest first, and filters by domain", async () => {
      for (const url of [
        "https://example.com/1",
        "https://docs.example.com/2",
        "https://other.org/3",
        "https://example.com/4",
      ]) {
        await createLink(url);
      }

      const first = (await list({ limit: 2, domain: "example.com" })).body.result.data;
      expect(first.items.map((l: { originalUrl: string }) => l.originalUrl)).toEqual([
        "https://example.com/4",
        "https://docs.example.com/2",
      ]);
      const second = (await list({ limit: 2, domain: "example.com", cursor: first.nextCursor }))
        .body.result.data;
      expect(second.items.map((l: { originalUrl: string }) => l.originalUrl)).toEqual([
        "https://example.com/1",
      ]);
      expect(second.nextCursor).toBeNull();

      expect((await list({ limit: 2, cursor: "bm90LWFuLWlk" })).status).toBe(400);
    });

    it("updates the destination in MongoDB and the next redirect uses it", async () => {
      const { shortUrl } = await createLink("https://example.com/old");
      await request(app).get(`/${shortUrl}`).expect(302); // cached

      await manage("update", { shortUrl, originalUrl: "https://example.org/new" }).expect(200);

      expect(await Url.findOne({ shortUrl }).lean()).toMatchObject({
        originalUrl: "https://example.org/new",
        domain: "example.org",
        domainKey: "org.example",
      });
      expect((await request(app).get(`/${shortUrl}`)).headers.location).toBe(
        "https://example.org/new",
      );
    });

    it("the update is guarded by the status read first (no lost moderation block)", async () => {
      const { shortUrl } = await createLink("https://example.com/");
      const repository = new UrlRepository();
      await Url.updateOne({ shortUrl }, { $set: { status: "blocked" } }); // concurrent block

      const result = await repository.update(shortUrl, "active", {
        originalUrl: "https://example.org/",
      });

      expect(result).toBeNull();
      expect((await Url.findOne({ shortUrl }).lean())?.originalUrl).toBe("https://example.com/");
    });

    it("soft delete keeps the document so the alias stays taken", async () => {
      await request(app)
        .post("/trpc/url.create")
        .send({ originalUrl: "https://example.com/", alias: "keep-me" })
        .expect(200);

      await manage("delete", { shortUrl: "keep-me" }).expect(200);

      expect((await Url.findOne({ shortUrl: "keep-me" }).lean())?.deletedAt).toBeInstanceOf(Date);
      await request(app).get("/keep-me").expect(404);
      const again = await request(app)
        .post("/trpc/url.create")
        .send({ originalUrl: "https://evil.example/", alias: "keep-me" });
      expect(again.status).toBe(409);
    });

    it("caches the expiry with the link and answers 410 once it passes", async () => {
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
      const res = await request(app)
        .post("/trpc/url.create")
        .send({ originalUrl: "https://example.com/", expiresAt: expiresAt.toISOString() });
      const { shortUrl } = res.body.result.data;

      expect(JSON.parse((await redisClient.get(`url:${shortUrl}`))!)).toMatchObject({
        e: expiresAt.getTime(),
      });

      await Url.updateOne({ shortUrl }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      await redisClient.del(`url:${shortUrl}`);
      const gone = await request(app).get(`/${shortUrl}`);
      expect(gone.status).toBe(410);
      expect(gone.body.code).toBe("LINK_EXPIRED");
    });

    it("negative-caches unknown codes in Redis for 60 seconds", async () => {
      await request(app).get("/unknown1").expect(404);

      expect(await redisClient.get("url:unknown1")).toBe("-");
      const ttl = await redisClient.ttl("url:unknown1");
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60);
      await request(app).get("/unknown1").expect(404);
    });

    it("has no TTL index on expiresAt (expired links are kept on purpose)", async () => {
      const indexes = await Url.collection.indexes();
      expect(indexes.some((index) => "expiresAt" in index.key)).toBe(false);
      expect(indexes.some((index) => index.key.status === 1 && index.key._id === -1)).toBe(true);
    });
  });

  describe("custom aliases", () => {
    it("creates and redirects an alias", async () => {
      const res = await request(app)
        .post("/trpc/url.create")
        .send({ originalUrl: "https://example.com/launch", alias: "launch-2027" });
      expect(res.status).toBe(200);
      expect(res.body.result.data.shortUrl).toBe("launch-2027");

      const redirect = await request(app).get("/launch-2027");
      expect(redirect.status).toBe(302);
      expect(redirect.headers.location).toBe("https://example.com/launch");
      expect(await redisClient.get(COUNTER_KEY)).toBeNull(); // no id used
    });

    it("lets exactly one of two concurrent requests win the same alias", async () => {
      const create = (n: number) =>
        request(app)
          .post("/trpc/url.create")
          .send({ originalUrl: `https://example.com/${n}`, alias: "contested" });

      const results = await Promise.all([create(1), create(2)]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const loser = results.find((r) => r.status === 409)!;
      expect(loser.body.error.data.code).toBe("CONFLICT");
      expect(await Url.countDocuments({ shortUrl: "contested" })).toBe(1);
    });
  });

  it("redirects on a cache miss and refills the cache", async () => {
    const { shortUrl } = await createLink("https://example.com/landing");
    await redisClient.del(`url:${shortUrl}`);

    const res = await request(app).get(`/${shortUrl}`);

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("https://example.com/landing");
    expect(await redisClient.exists(`url:${shortUrl}`)).toBe(1);
  });

  it("stores exactly one click per redirect and none per lookup", async () => {
    const { shortUrl } = await createLink();

    await request(app).get(`/${shortUrl}`).set("User-Agent", BROWSER_UA).expect(302);
    await request(app).get(`/${shortUrl}`).set("User-Agent", BROWSER_UA).expect(302);
    await request(app)
      .get(`/trpc/url.getOriginalUrl?input=${encodeURIComponent(JSON.stringify({ shortUrl }))}`)
      .expect(200);

    await vi.waitFor(async () => {
      await flushClicks();
      expect(await clicksOf(shortUrl)).toBe(2);
    });
  });

  it("returns 404 for an unknown code", async () => {
    await request(app).get("/zzzzzz").expect(404);
  });

  it("has exactly one, unique index on shortUrl (regression: was declared 3 times)", async () => {
    const indexes = await Url.collection.indexes();
    const shortUrlIndexes = indexes.filter((index) => "shortUrl" in index.key);

    expect(shortUrlIndexes).toHaveLength(1);
    expect(shortUrlIndexes[0].unique).toBe(true);
  });

  it("reports ready when MongoDB and Redis are up", async () => {
    const res = await request(app).get("/ready");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ready", checks: { mongodb: "up", redis: "up" } });
  });

  describe("when Redis goes down", () => {
    it("keeps redirecting from MongoDB, fails creation with 503, and stays ready but degraded", async () => {
      const { shortUrl } = await createLink("https://example.com/landing");
      redisClient.destroy();

      try {
        const redirect = await request(app).get(`/${shortUrl}`).set("User-Agent", BROWSER_UA);
        expect(redirect.status).toBe(302);
        expect(redirect.headers.location).toBe("https://example.com/landing");
        // The click stream is down too: the click is counted in MongoDB directly.
        await vi.waitFor(async () => expect(await clicksOf(shortUrl)).toBe(1));

        const create = await request(app)
          .post("/trpc/url.create")
          .send({ originalUrl: "https://example.com/new" });
        expect(create.status).toBe(503);
        expect(create.body.error.data.code).toBe("SERVICE_UNAVAILABLE");

        const ready = await request(app).get("/ready");
        expect(ready.status).toBe(200);
        expect(ready.body).toEqual({
          status: "degraded",
          checks: { mongodb: "up", redis: "down" },
        });

        const health = await request(app).get("/health");
        expect(health.status).toBe(200);
      } finally {
        await initRedis();
      }
    });
  });

  describe("trust and safety", () => {
    const admin = (procedure: string, input: unknown) =>
      request(app)
        .post(`/trpc/admin.${procedure}`)
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
        .send(input as object);

    it("stores the reversed domain so subdomain blocks are an index prefix scan", async () => {
      const { shortUrl } = await createLink("https://WWW.Example.com./page");
      const doc = await Url.findOne({ shortUrl }).lean();
      expect(doc).toMatchObject({ domain: "www.example.com", domainKey: "com.example.www" });
    });

    it("blocking a domain blocks existing links on it and its subdomains, but not look-alikes", async () => {
      const apex = await createLink("https://example.com/a");
      const sub = await createLink("https://mail.example.com/b");
      const lookalike = await createLink("https://notexample.com/c");
      await request(app).get(`/${sub.shortUrl}`).expect(302); // cached as active

      const res = await admin("blockDomain", { domain: "example.com", reason: "phishing kit" });
      expect(res.status).toBe(200);
      expect(res.body.result.data).toEqual({ domain: "example.com", blockedLinks: 2 });

      // Cache was evicted: the next redirect sees the new status, not a stale 302.
      const blocked = await request(app).get(`/${sub.shortUrl}`);
      expect(blocked.status).toBe(410);
      expect(blocked.body.code).toBe("LINK_BLOCKED");
      expect(blocked.headers.location).toBeUndefined();
      await request(app).get(`/${apex.shortUrl}`).expect(410);
      await request(app).get(`/${lookalike.shortUrl}`).expect(302);

      const create = await request(app)
        .post("/trpc/url.create")
        .send({ originalUrl: "https://login.example.com/" });
      expect(create.status).toBe(400);
      expect(create.body.error.message).toContain("Domain example.com is blocked: phishing kit");
    });

    it("counts one report per reporter and flags the link at the threshold", async () => {
      const proxied = buildApp(
        { createPerMinute: 1_000, apiPerMinute: 1_000, redirectPerMinute: 1_000 },
        { trustProxy: 1 },
      );
      const { shortUrl } = await createLink("https://example.com/promo");
      const report = (ip: string) =>
        request(proxied)
          .post("/trpc/url.report")
          .set("X-Forwarded-For", ip)
          .send({ shortUrl, reason: "spam" });

      await report("203.0.113.1").expect(200);
      await report("203.0.113.1").expect(200);
      expect(await AbuseReport.countDocuments({ shortUrl })).toBe(1);
      expect((await Url.findOne({ shortUrl }).lean())?.status).toBe("active");

      await report("203.0.113.2").expect(200);
      const doc = await Url.findOne({ shortUrl }).lean();
      expect(doc?.status).toBe("flagged");
      expect(doc?.statusReason).toBe("Reported by 2 users, pending review");

      // No raw IPs are stored.
      const stored = await AbuseReport.find({ shortUrl }).lean();
      expect(JSON.stringify(stored)).not.toContain("203.0.113");

      const warning = await request(app).get(`/${shortUrl}`);
      expect(warning.status).toBe(200);
      expect(warning.headers["content-security-policy"]).toContain("default-src 'none'");
      await request(app).get(`/${shortUrl}?confirm=1`).expect(302);
    });

    it("reads cache entries written before link statuses existed", async () => {
      const { shortUrl } = await createLink("https://example.com/landing");
      await redisClient.set(`url:${shortUrl}`, "https://example.com/legacy");

      const res = await request(app).get(`/${shortUrl}`);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe("https://example.com/legacy");
    });
  });

  describe("accounts and API keys", () => {
    const createUser = async (email: string) => {
      const res = await request(app)
        .post("/trpc/admin.createUser")
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
        .send({ email });
      expect(res.status).toBe(200);
      return res.body.result.data as { user: { id: string }; apiKey: { apiKey: string } };
    };

    const createAs = (key: string, originalUrl: string) =>
      request(app)
        .post("/trpc/url.create")
        .set("Authorization", `Bearer ${key}`)
        .send({ originalUrl });

    it("stores only the key hash and enforces the unique email index", async () => {
      const { user, apiKey } = await createUser("ada@example.com");

      const stored = await ApiKey.findOne({ userId: user.id }).lean();
      expect(stored?.keyHash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(stored)).not.toContain(apiKey.apiKey.slice(17));

      const duplicate = await request(app)
        .post("/trpc/admin.createUser")
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
        .send({ email: "Ada@Example.com" });
      expect(duplicate.status).toBe(409);
    });

    it("records the owner and hides links from other users", async () => {
      const ada = await createUser("ada@example.com");
      const bob = await createUser("bob@example.com");
      const { shortUrl } = (await createAs(ada.apiKey.apiKey, "https://ada.example")).body.result
        .data;

      const doc = await Url.findOne({ shortUrl }).lean();
      expect(doc?.ownerId?.toString()).toBe(ada.user.id);

      const list = (key: string) =>
        request(app).get("/trpc/links.list?input=%7B%7D").set("Authorization", `Bearer ${key}`);
      expect((await list(ada.apiKey.apiKey)).body.result.data.items).toHaveLength(1);
      expect((await list(bob.apiKey.apiKey)).body.result.data.items).toHaveLength(0);
      const del = await request(app)
        .post("/trpc/links.delete")
        .set("Authorization", `Bearer ${bob.apiKey.apiKey}`)
        .send({ shortUrl });
      expect(del.status).toBe(404);
    });

    it("keeps the daily quota in a Redis key that expires", async () => {
      const { user, apiKey } = await createUser("ada@example.com");
      for (const n of [1, 2, 3]) {
        expect((await createAs(apiKey.apiKey, `https://example.com/${n}`)).status).toBe(200);
      }
      expect((await createAs(apiKey.apiKey, "https://example.com/4")).status).toBe(429);

      const key = `quota:links:${user.id}:${new Date().toISOString().slice(0, 10)}`;
      expect(await redisClient.get(key)).toBe("3");
      const ttl = await redisClient.ttl(key);
      expect(ttl).toBeGreaterThan(24 * 60 * 60);
      expect(ttl).toBeLessThanOrEqual(2 * 24 * 60 * 60);
    });
  });

  describe("click analytics (Redis Stream -> MongoDB)", () => {
    const visit = (shortUrl: string, headers: Record<string, string>) =>
      request(app).get(`/${shortUrl}`).set(headers).expect(302);

    it("moves events through the stream into stats, filtering bots", async () => {
      const { shortUrl } = await createLink();
      await visit(shortUrl, {
        "User-Agent": BROWSER_UA,
        Referer: "https://www.news.example/post/1",
        "CF-IPCountry": "de",
      });
      await visit(shortUrl, { "User-Agent": BROWSER_UA, "CF-IPCountry": "DE" });
      await visit(shortUrl, {
        "User-Agent": "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
      });

      await vi.waitFor(async () => {
        await flushClicks();
        expect(await Click.countDocuments({ shortUrl })).toBe(3);
      });
      // Processed entries are acknowledged and deleted from the stream.
      expect(await redisClient.xLen(CLICK_STREAM_KEY)).toBe(0);

      const res = await request(app)
        .get(`/trpc/links.stats?input=${encodeURIComponent(JSON.stringify({ shortUrl }))}`)
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`);
      expect(res.status).toBe(200);
      const stats = res.body.result.data;
      expect(stats).toMatchObject({
        totalClicks: 2,
        clicks: 2,
        uniqueVisitors: 1,
        botClicks: 1,
        referrers: [
          { value: "direct", clicks: 1 },
          { value: "news.example", clicks: 1 },
        ],
        countries: [{ value: "DE", clicks: 2 }],
        devices: [{ value: "mobile", clicks: 2 }],
        browsers: [{ value: "Safari", clicks: 2 }],
        os: [{ value: "iOS", clicks: 2 }],
      });
      expect(stats.timeseries).toHaveLength(31);
      expect(stats.timeseries.at(-1)).toEqual({
        date: new Date().toISOString().slice(0, 10),
        clicks: 2,
      });
    });

    it("stores a redelivered batch only once (crash before acknowledging)", async () => {
      const { shortUrl } = await createLink();
      await visit(shortUrl, { "User-Agent": BROWSER_UA });
      await vi.waitFor(async () => expect(await redisClient.xLen(CLICK_STREAM_KEY)).toBe(1));

      // Read and store, but "crash" before XACK: the entry stays pending.
      const entries = await clickStream.read(10);
      await clickRepository.store(entries.map((entry) => decodeClick(entry.id, entry.fields)!));

      // Another worker takes the stale entry over and processes it again.
      const reclaimed = await clickStream.claimStale(0, 10);
      expect(reclaimed.map((entry) => entry.id)).toEqual(entries.map((entry) => entry.id));
      await clickRepository.store(reclaimed.map((entry) => decodeClick(entry.id, entry.fields)!));
      await clickStream.ack(reclaimed.map((entry) => entry.id));

      expect(await Click.countDocuments({ shortUrl })).toBe(1);
      expect(await clicksOf(shortUrl)).toBe(1);
      const pending = await redisClient.xPending(CLICK_STREAM_KEY, CLICK_GROUP);
      expect(pending.pending).toBe(0);
    });

    it("has the stats and retention indexes", async () => {
      const indexes = await Click.collection.indexes();
      expect(indexes.map((index) => index.key)).toEqual(
        expect.arrayContaining([{ shortUrl: 1, ts: 1 }, { ts: 1 }]),
      );
      expect(
        indexes.find((index) => "ts" in index.key && !("shortUrl" in index.key)),
      ).toMatchObject({
        expireAfterSeconds: 400 * 24 * 60 * 60,
      });
    });
  });

  describe("rate limiting (Redis store)", () => {
    it("shares one budget across app instances, like multiple servers behind a load balancer", async () => {
      const limits = { createPerMinute: 3, apiPerMinute: 1_000, redirectPerMinute: 1_000 };
      const serverA = buildApp(limits);
      const serverB = buildApp(limits);
      const create = (target: Express) =>
        request(target).post("/trpc/url.create").send({ originalUrl: "https://example.com" });

      expect((await create(serverA)).status).toBe(200);
      expect((await create(serverB)).status).toBe(200);
      expect((await create(serverA)).status).toBe(200);

      const blocked = await create(serverB);
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.data.code).toBe("TOO_MANY_REQUESTS");
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);

      const keys = await redisClient.keys("rl:create:*");
      expect(keys).toHaveLength(1);
    });
  });
});
