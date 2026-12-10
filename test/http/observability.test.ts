import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createApp, type AppDependencies } from "../../src/app.js";
import logger from "../../src/config/logger.config.js";
import {
  BROWSER_UA,
  createInMemoryService,
  healthyDeps,
  TEST_BASE_URL,
  testSecurity,
} from "../fakes/in-memory.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const METRICS_TOKEN = "metrics-token-0123456789";

describe("Observability over HTTP", () => {
  let app: Express;
  let ctx: ReturnType<typeof createInMemoryService>;

  const build = (overrides: Partial<AppDependencies> = {}) => {
    app = createApp({
      urlService: ctx.service,
      links: ctx.links,
      accounts: ctx.accounts,
      analytics: ctx.analytics,
      clicks: ctx.clicks,
      moderation: ctx.moderation,
      health: healthyDeps(),
      security: testSecurity(),
      ...overrides,
    });
  };

  /** Sum of a metric's samples whose labels include `labels` (0 if none). */
  const sample = (text: string, name: string, labels: Record<string, string>) => {
    const want = Object.entries(labels).map(([key, value]) => `${key}="${value}"`);
    return text
      .split("\n")
      .filter((row) => row.startsWith(`${name}{`) && want.every((label) => row.includes(label)))
      .reduce((sum, row) => sum + Number(row.split(" ").at(-1)), 0);
  };

  const scrape = async () => (await request(app).get("/metrics").expect(200)).text;

  beforeEach(() => {
    ctx = createInMemoryService();
    build();
  });

  describe("correlation id", () => {
    it("generates one and returns it in X-Correlation-Id", async () => {
      const res = await request(app).get("/api/v1/ping");
      expect(res.headers["x-correlation-id"]).toMatch(UUID_REGEX);
    });

    it.each([
      ["X-Correlation-Id", "gateway-req-12345"],
      ["X-Request-Id", "0f8c2e7a-aaaa-bbbb-cccc-1234567890ab"],
    ])("reuses a well-formed %s from the caller", async (header, id) => {
      const res = await request(app).get("/api/v1/ping").set(header, id);
      expect(res.headers["x-correlation-id"]).toBe(id);
    });

    it.each([
      ["too short", "abc"],
      ["too long", "a".repeat(65)],
      ["with JSON", '{"level":"error"}'],
      ["with spaces", "id with spaces 123"],
    ])("replaces an id that is %s", async (_name, id) => {
      const res = await request(app).get("/api/v1/ping").set("X-Correlation-Id", id);
      expect(res.headers["x-correlation-id"]).toMatch(UUID_REGEX);
    });
  });

  describe("request log", () => {
    it("writes one line per request with route, status and timing, without the query string", async () => {
      const log = vi.spyOn(logger, "log");
      const res = await request(app).get(
        `/trpc/url.getOriginalUrl?input=${encodeURIComponent('{"shortUrl":"secret-ish"}')}`,
      );

      const call = log.mock.calls.find(
        ([level, message]) => level === "http" && message === "request",
      );
      expect(call).toBeDefined();
      const meta = (call as unknown[])[2] as Record<string, unknown>;
      expect(meta).toMatchObject({
        method: "GET",
        path: "/trpc/url.getOriginalUrl",
        route: "/trpc/url.getOriginalUrl",
        status: res.status,
      });
      expect(meta.durationMs).toEqual(expect.any(Number));
      expect(JSON.stringify(meta)).not.toContain("secret-ish");
    });

    it("logs 5xx at error level", async () => {
      const log = vi.spyOn(logger, "log");
      vi.spyOn(ctx.service, "getOriginalUrl").mockRejectedValue(new Error("boom"));

      await request(app).get("/abc1234").expect(500);

      expect(
        log.mock.calls.some(([level, message]) => level === "error" && message === "request"),
      ).toBe(true);
    });

    it("doesn't log or time probes", async () => {
      const log = vi.spyOn(logger, "log");
      await request(app).get("/health").expect(200);
      expect(log.mock.calls.some(([, message]) => message === "request")).toBe(false);
    });
  });

  describe("/metrics", () => {
    it("serves Prometheus text with default process metrics", async () => {
      const res = await request(app).get("/metrics").expect(200);
      expect(res.headers["content-type"]).toContain("text/plain");
      expect(res.text).toContain("process_cpu_user_seconds_total");
      expect(res.text).toContain("nodejs_eventloop_lag_seconds");
    });

    it("labels latency by route template, never by raw path", async () => {
      const { shortUrl } = (
        await request(app).post("/trpc/url.create").send({ originalUrl: "https://example.com" })
      ).body.result.data;
      await request(app).get(`/${shortUrl}`).set("User-Agent", BROWSER_UA).expect(302);
      await request(app).get("/wp-admin/setup.php").expect(404);
      await request(app).get("/api/v1/ping").expect(200);
      await request(app).post("/trpc/no.suchThing").send({});

      const text = await scrape();
      const count = (labels: Record<string, string>) =>
        sample(text, "http_request_duration_seconds_count", labels);

      expect(count({ route: "/trpc/url.create", status: "200" })).toBeGreaterThanOrEqual(1);
      expect(count({ route: "/:shortUrl", status: "302" })).toBeGreaterThanOrEqual(1);
      expect(count({ route: "unmatched", status: "404" })).toBeGreaterThanOrEqual(2);
      expect(count({ route: "/api/v1/ping", status: "200" })).toBeGreaterThanOrEqual(1);
      expect(text).not.toContain(shortUrl);
      expect(text).not.toContain("wp-admin");
      expect(text).not.toContain("no.suchThing");
    });

    it("counts business events", async () => {
      const before = await scrape();
      const created = sample(before, "links_created_total", { type: "alias", owner: "anonymous" });
      const redirected = sample(before, "redirects_total", { outcome: "redirect" });
      const notFound = sample(before, "redirects_total", { outcome: "not_found" });

      await request(app)
        .post("/trpc/url.create")
        .send({ originalUrl: "https://example.com", alias: "metrics-demo" })
        .expect(200);
      await request(app).get("/metrics-demo").set("User-Agent", BROWSER_UA).expect(302);
      await request(app).get("/zzzzzzz").expect(404);

      const after = await scrape();
      expect(sample(after, "links_created_total", { type: "alias", owner: "anonymous" })).toBe(
        created + 1,
      );
      expect(sample(after, "redirects_total", { outcome: "redirect" })).toBe(redirected + 1);
      expect(sample(after, "redirects_total", { outcome: "not_found" })).toBe(notFound + 1);
    });

    it("requires the bearer token when one is configured", async () => {
      build({ metrics: { enabled: true, token: METRICS_TOKEN } });

      expect((await request(app).get("/metrics")).status).toBe(401);
      expect(
        (await request(app).get("/metrics").set("Authorization", "Bearer wrong-token-123456"))
          .status,
      ).toBe(401);
      await request(app)
        .get("/metrics")
        .set("Authorization", `Bearer ${METRICS_TOKEN}`)
        .expect(200);
    });

    it("isn't served when disabled", async () => {
      build({ metrics: { enabled: false } });
      const res = await request(app).get("/metrics");
      expect(res.status).toBe(404);
      expect(res.text).not.toContain("process_cpu");
    });
  });

  describe("API docs", () => {
    it("serves the OpenAPI document and Swagger UI when enabled", async () => {
      build({ apiDocs: { baseUrl: TEST_BASE_URL } });

      const spec = await request(app).get("/openapi.json").expect(200);
      expect(spec.body.openapi).toBe("3.1.0");
      expect(spec.body.paths["/trpc/url.create"]).toBeDefined();

      const ui = await request(app).get("/docs/").expect(200);
      expect(ui.text).toContain("swagger-ui");
    });

    it("isn't served when disabled", async () => {
      expect((await request(app).get("/openapi.json")).status).toBe(404);
    });
  });
});
