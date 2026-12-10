import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp, type SecurityOptions } from "../../src/app.js";
import { createInMemoryService, healthyDeps, testSecurity } from "../fakes/in-memory.js";

const buildApp = (security: Partial<SecurityOptions> = {}) => {
  const ctx = createInMemoryService();
  const app = createApp({
    urlService: ctx.service,
    links: ctx.links,
    accounts: ctx.accounts,
    analytics: ctx.analytics,
    clicks: ctx.clicks,
    moderation: ctx.moderation,
    health: healthyDeps(),
    security: testSecurity(security),
  });
  return { app, ctx };
};

const limits = (overrides: Partial<SecurityOptions["rateLimits"]>) => ({
  rateLimits: {
    createPerMinute: 1_000,
    apiPerMinute: 1_000,
    redirectPerMinute: 1_000,
    ...overrides,
  },
});

const create = (app: Parameters<typeof request>[0], originalUrl = "https://example.com") =>
  request(app).post("/trpc/url.create").send({ originalUrl });

describe("security headers", () => {
  it.each(["/health", "/api/v1/ping", "/zzzz"])("are set on %s", async (path) => {
    const { app } = buildApp();

    const res = await request(app).get(path);

    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["strict-transport-security"]).toBeDefined();
    expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("redirects don't leak the referring page to the destination", async () => {
    const { app, ctx } = buildApp();
    const { shortUrl } = await ctx.service.createShortUrl("https://example.com");

    const res = await request(app).get(`/${shortUrl}`);

    expect(res.status).toBe(302);
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
  });
});

describe("CORS", () => {
  const allowed = "https://app.example.com";

  it("allows listed origins on the API", async () => {
    const { app } = buildApp({ corsOrigins: [allowed] });

    const res = await request(app).get("/api/v1/ping").set("Origin", allowed);

    expect(res.headers["access-control-allow-origin"]).toBe(allowed);
  });

  it("sends no CORS headers to unlisted origins", async () => {
    const { app } = buildApp({ corsOrigins: [allowed] });

    const res = await request(app).get("/api/v1/ping").set("Origin", "https://evil.example");

    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("answers preflight requests for tRPC", async () => {
    const { app } = buildApp({ corsOrigins: [allowed] });

    const res = await request(app)
      .options("/trpc/url.create")
      .set("Origin", allowed)
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "content-type");

    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe(allowed);
    expect(res.headers["access-control-allow-methods"]).toBe("GET,POST");
  });

  it("is off entirely when no origins are configured", async () => {
    const { app } = buildApp({ corsOrigins: [] });

    const res = await request(app).get("/api/v1/ping").set("Origin", allowed);

    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("does not apply to redirects", async () => {
    const { app, ctx } = buildApp({ corsOrigins: [allowed] });
    const { shortUrl } = await ctx.service.createShortUrl("https://example.com");

    const res = await request(app).get(`/${shortUrl}`).set("Origin", allowed);

    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("request bodies", () => {
  it("rejects malformed JSON on REST routes with 400, not 500 (regression)", async () => {
    const { app } = buildApp();

    const res = await request(app)
      .post("/api/v1/ping")
      .set("Content-Type", "application/json")
      .send("{not json");

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      success: false,
      code: "BAD_REQUEST",
      message: "Malformed request body",
    });
  });

  it("rejects REST bodies over 10 KB with 413", async () => {
    const { app } = buildApp();

    const res = await request(app)
      .post("/api/v1/ping")
      .send({ padding: "x".repeat(11 * 1024) });

    expect(res.status).toBe(413);
    expect(res.body.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("rejects tRPC bodies over 10 KB with 413 PAYLOAD_TOO_LARGE", async () => {
    const { app, ctx } = buildApp();

    const res = await create(app, "https://example.com/" + "a".repeat(11 * 1024));

    expect(res.status).toBe(413);
    expect(res.body.error.data.code).toBe("PAYLOAD_TOO_LARGE");
    expect(ctx.store.records.size).toBe(0);
  });

  it("rejects malformed JSON on tRPC with a tRPC error", async () => {
    const { app } = buildApp();

    const res = await request(app)
      .post("/trpc/url.create")
      .set("Content-Type", "application/json")
      .send("{not json");

    expect(res.status).toBe(400);
    expect(res.body.error).toBeDefined();
  });
});

describe("tRPC batching", () => {
  it("is disabled, so many creates can't ride on one rate-limited request", async () => {
    const { app, ctx } = buildApp(limits({ createPerMinute: 1 }));
    const input = JSON.stringify({
      0: { originalUrl: "https://a.example" },
      1: { originalUrl: "https://b.example" },
    });

    const res = await request(app)
      .post("/trpc/url.create,url.create?batch=1")
      .set("Content-Type", "application/json")
      .send(input);

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(ctx.store.records.size).toBe(0);
  });
});

describe("rate limiting", () => {
  it("limits url.create per client and returns a tRPC-shaped 429", async () => {
    const { app } = buildApp(limits({ createPerMinute: 2 }));

    expect((await create(app)).status).toBe(200);
    expect((await create(app)).status).toBe(200);
    const res = await create(app);

    expect(res.status).toBe(429);
    expect(res.body).toEqual({
      error: {
        message: "Too many requests, please try again later",
        code: -32029,
        data: { code: "TOO_MANY_REQUESTS", httpStatus: 429 },
      },
    });
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("advertises the policy with IETF RateLimit headers", async () => {
    const { app } = buildApp(limits({ createPerMinute: 5 }));

    const res = await create(app);

    expect(res.headers["ratelimit-policy"]).toContain('"create"; q=5; w=60');
    expect(res.headers["ratelimit"]).toContain('"create"; r=4');
  });

  it("limits redirects with a REST-shaped 429", async () => {
    const { app, ctx } = buildApp(limits({ redirectPerMinute: 2 }));
    const { shortUrl } = await ctx.service.createShortUrl("https://example.com");

    await request(app).get(`/${shortUrl}`).expect(302);
    await request(app).get(`/${shortUrl}`).expect(302);
    const res = await request(app).get(`/${shortUrl}`);

    expect(res.status).toBe(429);
    expect(res.body).toEqual({
      success: false,
      code: "TOO_MANY_REQUESTS",
      message: "Too many requests, please try again later",
    });
  });

  it("limits other API calls (lookups) with the api budget", async () => {
    const { app } = buildApp(limits({ apiPerMinute: 2 }));
    const lookup = () =>
      request(app).get(
        `/trpc/url.getOriginalUrl?input=${encodeURIComponent(JSON.stringify({ shortUrl: "abc" }))}`,
      );

    await lookup();
    await lookup();

    expect((await lookup()).status).toBe(429);
  });

  it("never limits health probes", async () => {
    const { app } = buildApp(limits({ apiPerMinute: 1, redirectPerMinute: 1, createPerMinute: 1 }));

    for (let i = 0; i < 10; i++) {
      await request(app).get("/health").expect(200);
      await request(app).get("/ready").expect(200);
    }
  });

  it("ignores a spoofed X-Forwarded-For when no proxy is trusted", async () => {
    const { app } = buildApp({ trustProxy: 0, ...limits({ createPerMinute: 1 }) });

    await create(app).set("X-Forwarded-For", "203.0.113.1").expect(200);
    const res = await create(app).set("X-Forwarded-For", "203.0.113.2");

    expect(res.status).toBe(429);
  });

  it("keys on the real client IP from X-Forwarded-For behind a trusted proxy", async () => {
    const { app } = buildApp({ trustProxy: 1, ...limits({ createPerMinute: 1 }) });

    await create(app).set("X-Forwarded-For", "203.0.113.1").expect(200);
    await create(app).set("X-Forwarded-For", "203.0.113.2").expect(200);
    const res = await create(app).set("X-Forwarded-For", "203.0.113.1");

    expect(res.status).toBe(429);
  });
});

describe("unknown routes", () => {
  it.each([
    ["post", "/abc"],
    ["get", "/a/b"],
    ["delete", "/api/v1/ping"],
  ] as const)("%s %s returns a JSON 404", async (method, path) => {
    const { app } = buildApp();

    const res = await request(app)[method](path);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, code: "NOT_FOUND", message: "Route not found" });
  });
});
