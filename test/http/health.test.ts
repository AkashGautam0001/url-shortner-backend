import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../../src/app.js";
import type { HealthDependencies } from "../../src/controllers/health.controller.js";
import { createInMemoryService, healthyDeps, testSecurity } from "../fakes/in-memory.js";

const buildApp = (health: Partial<HealthDependencies> = {}) => {
  const ctx = createInMemoryService();
  const app = createApp({
    urlService: ctx.service,
    links: ctx.links,
    accounts: ctx.accounts,
    analytics: ctx.analytics,
    clicks: ctx.clicks,
    moderation: ctx.moderation,
    health: { ...healthyDeps(), ...health },
    security: testSecurity(),
  });
  return { app, ctx };
};

const failing = async () => {
  throw new Error("connection refused");
};

describe("GET /health (liveness)", () => {
  it("returns 200 without checking dependencies", async () => {
    const mongodb = vi.fn(failing);
    const { app } = buildApp({ checks: { mongodb } });

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(mongodb).not.toHaveBeenCalled();
  });

  it("is served by the probe route, not treated as a short code", async () => {
    const { app, ctx } = buildApp();
    const cacheSpy = vi.spyOn(ctx.cache, "getUrlMapping");

    await request(app).get("/health").expect(200);

    expect(cacheSpy).not.toHaveBeenCalled();
  });
});

describe("GET /ready (readiness)", () => {
  it("returns 200 when every dependency is up", async () => {
    const { app } = buildApp();

    const res = await request(app).get("/ready");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ready", checks: { mongodb: "up", redis: "up" } });
  });

  it("returns 503 not_ready when a critical dependency is down", async () => {
    const { app } = buildApp({ checks: { mongodb: failing } });

    const res = await request(app).get("/ready");

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "not_ready", checks: { mongodb: "down", redis: "up" } });
  });

  it("stays in rotation (200 degraded) when only an optional dependency is down", async () => {
    // Every instance shares Redis: failing readiness here would remove ALL
    // instances at once and turn degraded service into a full outage.
    const { app } = buildApp({ optionalChecks: { redis: failing } });

    const res = await request(app).get("/ready");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "degraded", checks: { mongodb: "up", redis: "down" } });
  });

  it("treats a hung dependency as down instead of hanging the probe", async () => {
    const hang = () => new Promise<void>(() => {});
    const { app } = buildApp({ checks: { mongodb: hang }, checkTimeoutMs: 50 });

    const res = await request(app).get("/ready");

    expect(res.status).toBe(503);
    expect(res.body.checks.mongodb).toBe("down");
  });

  it("returns 503 while shutting down, without running checks", async () => {
    const mongodb = vi.fn(async () => {});
    const { app } = buildApp({ checks: { mongodb }, isShuttingDown: () => true });

    const res = await request(app).get("/ready");

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "shutting_down" });
    expect(mongodb).not.toHaveBeenCalled();
  });
});

describe("dependency outages over HTTP", () => {
  it("url.create returns 503 SERVICE_UNAVAILABLE when the counter is down", async () => {
    const { app, ctx } = buildApp();
    vi.spyOn(ctx.counter, "reserve").mockRejectedValue(new Error("redis down"));

    const res = await request(app)
      .post("/trpc/url.create")
      .send({ originalUrl: "https://example.com" });

    expect(res.status).toBe(503);
    expect(res.body.error.data.code).toBe("SERVICE_UNAVAILABLE");
  });

  it("redirects still work when the cache is down", async () => {
    const { app, ctx } = buildApp();
    const { shortUrl } = await ctx.service.createShortUrl("https://example.com/landing");
    vi.spyOn(ctx.cache, "getUrlMapping").mockRejectedValue(new Error("redis down"));

    const res = await request(app).get(`/${shortUrl}`);

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("https://example.com/landing");
  });
});
