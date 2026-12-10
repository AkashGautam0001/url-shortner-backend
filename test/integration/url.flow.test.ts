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
import { CacheRepository } from "../../src/repositories/cache.repository.js";
import { UrlRepository } from "../../src/repositories/url.repository.js";
import { UrlService } from "../../src/services/url.service.js";

/**
 * End-to-end flow against real MongoDB and Redis (Testcontainers):
 * the same wiring as server.ts, minus app.listen().
 */

/** Same wiring as server.ts. Built after Redis connects (the rate-limit store needs it). */
const buildApp = (rateLimits: SecurityOptions["rateLimits"]) =>
  createApp({
    urlService: new UrlService(new UrlRepository(), new CacheRepository()),
    health: {
      checks: { mongodb: pingDB },
      optionalChecks: { redis: pingRedis },
      isShuttingDown: () => false,
    },
    security: {
      trustProxy: 0,
      corsOrigins: [],
      rateLimits,
      rateLimitStore: createRedisRateLimitStore,
    },
  });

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
    await Url.syncIndexes();
    app = buildApp({ createPerMinute: 1_000, apiPerMinute: 1_000, redirectPerMinute: 1_000 });
  });

  afterAll(async () => {
    await disconnectDB();
    await closeRedis();
  });

  beforeEach(async () => {
    await Url.deleteMany({});
    await redisClient.flushDb();
  });

  it("persists the link in MongoDB and caches it in Redis for 24h", async () => {
    const { shortUrl } = await createLink("https://example.com/landing");

    const doc = await Url.findOne({ shortUrl }).lean();
    expect(doc).toMatchObject({ originalUrl: "https://example.com/landing", clicks: 0 });

    expect(await redisClient.get(`url:${shortUrl}`)).toBe("https://example.com/landing");
    const ttl = await redisClient.ttl(`url:${shortUrl}`);
    expect(ttl).toBeGreaterThan(86_000);
    expect(ttl).toBeLessThanOrEqual(86_400);
  });

  it("allocates ids from the Redis counter", async () => {
    const a = await createLink("https://example.com/a");
    const b = await createLink("https://example.com/b");
    expect([a.shortUrl, b.shortUrl]).toEqual(["1", "2"]);
    expect(await redisClient.get("test:counter")).toBe("2");
  });

  it("redirects on a cache miss and refills the cache", async () => {
    const { shortUrl } = await createLink("https://example.com/landing");
    await redisClient.del(`url:${shortUrl}`);

    const res = await request(app).get(`/${shortUrl}`);

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("https://example.com/landing");
    expect(await redisClient.get(`url:${shortUrl}`)).toBe("https://example.com/landing");
  });

  it("stores exactly one click per redirect and none per lookup", async () => {
    const { shortUrl } = await createLink();

    await request(app).get(`/${shortUrl}`).expect(302);
    await request(app).get(`/${shortUrl}`).expect(302);
    await request(app)
      .get(`/trpc/url.getOriginalUrl?input=${encodeURIComponent(JSON.stringify({ shortUrl }))}`)
      .expect(200);

    await vi.waitFor(async () => expect(await clicksOf(shortUrl)).toBe(2));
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
        const redirect = await request(app).get(`/${shortUrl}`);
        expect(redirect.status).toBe(302);
        expect(redirect.headers.location).toBe("https://example.com/landing");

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
