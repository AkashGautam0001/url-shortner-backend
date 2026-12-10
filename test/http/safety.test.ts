import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createApp } from "../../src/app.js";
import {
  createInMemoryService,
  FakeThreatChecker,
  healthyDeps,
  testSecurity,
  BROWSER_UA,
} from "../fakes/in-memory.js";

const ADMIN_TOKEN = "test-admin-token-0123456789abcdef0123";

const query = (path: string, input: unknown) =>
  `${path}?input=${encodeURIComponent(JSON.stringify(input))}`;

describe("Trust and safety over HTTP", () => {
  let app: Express;
  let ctx: ReturnType<typeof createInMemoryService>;
  let threats: FakeThreatChecker;

  const build = (overrides: Parameters<typeof testSecurity>[0] = {}) =>
    createApp({
      urlService: ctx.service,
      links: ctx.links,
      accounts: ctx.accounts,
      analytics: ctx.analytics,
      clicks: ctx.clicks,
      moderation: ctx.moderation,
      adminToken: ADMIN_TOKEN,
      health: healthyDeps(),
      security: testSecurity(overrides),
    });

  const create = (originalUrl: string) =>
    request(app).post("/trpc/url.create").send({ originalUrl });

  const admin = (procedure: string, input?: unknown, token = ADMIN_TOKEN) =>
    request(app)
      .post(`/trpc/admin.${procedure}`)
      .set("Authorization", `Bearer ${token}`)
      .send((input ?? {}) as object);

  beforeEach(() => {
    threats = new FakeThreatChecker();
    ctx = createInMemoryService({ threatChecker: threats, reportsToFlag: 2 });
    app = build();
  });

  describe("url.create", () => {
    it("rejects unsafe destinations with 400 UNSAFE_URL and the reason", async () => {
      const res = await create("http://169.254.169.254/latest/meta-data/");

      expect(res.status).toBe(400);
      expect(res.body.error.data.code).toBe("BAD_REQUEST");
      expect(res.body.error.message).toBe(
        "This URL can't be shortened: Destination is a private or internal network address",
      );
      expect(ctx.store.records.size).toBe(0);
    });

    it("rejects destinations Safe Browsing reports as malicious", async () => {
      threats.threats.set("https://malware.example/", ["MALWARE"]);
      const res = await create("https://malware.example/");
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain("Flagged by Google Safe Browsing: MALWARE");
    });

    it("creates suspicious links as flagged and returns warnings", async () => {
      const res = await create("https://invoice.zip/pay");
      expect(res.status).toBe(200);
      expect(res.body.result.data).toMatchObject({
        status: "flagged",
        warnings: ['Top-level domain ".zip" is frequently used for abuse'],
      });
    });

    it("returns active with no warnings for a normal link", async () => {
      const res = await create("https://example.com/");
      expect(res.body.result.data).toMatchObject({ status: "active", warnings: [] });
    });
  });

  describe("GET /:shortUrl", () => {
    it("shows a locked-down warning page for flagged links instead of redirecting", async () => {
      const { shortUrl } = (await create("https://invoice.zip/pay")).body.result.data;

      const res = await request(app).get(`/${shortUrl}`);

      expect(res.status).toBe(200);
      expect(res.headers.location).toBeUndefined();
      expect(res.headers["content-type"]).toContain("text/html");
      expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(res.headers["x-robots-tag"]).toBe("noindex, nofollow");
      expect(res.headers["cache-control"]).toBe("private, no-store");
      expect(res.text).toContain("https://invoice.zip/pay");
      expect(res.text).toContain(`href="/${shortUrl}?confirm=1"`);
      expect(ctx.store.clicksOf(shortUrl)).toBe(0);
    });

    it("redirects a flagged link after the user confirms, counting the click", async () => {
      const { shortUrl } = (await create("https://invoice.zip/pay")).body.result.data;

      const res = await request(app).get(`/${shortUrl}?confirm=1`).set("User-Agent", BROWSER_UA);

      expect(res.status).toBe(302);
      expect(res.headers.location).toBe("https://invoice.zip/pay");
      await vi.waitFor(async () => {
        await ctx.flushClicks();
        expect(ctx.store.clicksOf(shortUrl)).toBe(1);
      });
    });

    it("returns 410 for blocked links without revealing the destination, even with confirm=1", async () => {
      const { shortUrl } = (await create("https://example.com/secret")).body.result.data;
      await ctx.moderation.setLinkStatus(shortUrl, "blocked", "phishing");

      for (const path of [`/${shortUrl}`, `/${shortUrl}?confirm=1`]) {
        const res = await request(app).get(path);
        expect(res.status).toBe(410);
        expect(res.body.code).toBe("LINK_BLOCKED");
        expect(res.headers.location).toBeUndefined();
        expect(JSON.stringify(res.body)).not.toContain("example.com");
      }
    });

    it("url.getOriginalUrl refuses blocked links too", async () => {
      const { shortUrl } = (await create("https://example.com/")).body.result.data;
      await ctx.moderation.setLinkStatus(shortUrl, "blocked");

      const res = await request(app).get(query("/trpc/url.getOriginalUrl", { shortUrl }));
      expect(res.status).toBe(403);
      expect(res.body.error.message).toBe(
        "This link has been disabled because it violates our policy",
      );
    });
  });

  describe("url.report", () => {
    it("accepts a report and flags the link once enough distinct clients report it", async () => {
      app = build({ trustProxy: 1 });
      const { shortUrl } = (await create("https://example.com/")).body.result.data;
      const report = (ip: string) =>
        request(app)
          .post("/trpc/url.report")
          .set("X-Forwarded-For", ip)
          .send({ shortUrl, reason: "phishing", details: "fake login page" });

      const first = await report("198.51.100.1");
      expect(first.status).toBe(200);
      expect(first.body.result.data).toEqual({ received: true });
      await report("198.51.100.1"); // duplicate: ignored
      expect(ctx.store.statusOf(shortUrl)).toBe("active");

      await report("198.51.100.2");
      expect(ctx.store.statusOf(shortUrl)).toBe("flagged");
      expect((await request(app).get(`/${shortUrl}`)).status).toBe(200); // warning page
    });

    it("validates the reason", async () => {
      const { shortUrl } = (await create("https://example.com/")).body.result.data;
      const res = await request(app)
        .post("/trpc/url.report")
        .send({ shortUrl, reason: "i-dont-like-it" });
      expect(res.status).toBe(400);
    });

    it("404s for an unknown link", async () => {
      const res = await request(app)
        .post("/trpc/url.report")
        .send({ shortUrl: "zzzzzz", reason: "spam" });
      expect(res.status).toBe(404);
    });

    it("has its own rate limit", async () => {
      app = build({
        rateLimits: { createPerMinute: 2, apiPerMinute: 1_000, redirectPerMinute: 1_000 },
      });
      const { shortUrl } = (await create("https://example.com/")).body.result.data;
      const report = () => request(app).post("/trpc/url.report").send({ shortUrl, reason: "spam" });

      expect((await report()).status).toBe(200);
      expect((await report()).status).toBe(200);
      const limited = await report();
      expect(limited.status).toBe(429);
      expect(limited.body.error.data.code).toBe("TOO_MANY_REQUESTS");
    });
  });

  describe("admin API", () => {
    it.each([
      ["no header", undefined, "Admin access required"],
      ["wrong token", "Bearer wrong-token", "Invalid, revoked or unrecognised credentials"],
      ["wrong scheme", `Basic ${ADMIN_TOKEN}`, "Invalid, revoked or unrecognised credentials"],
    ])("rejects requests with %s", async (_name, header, message) => {
      const req = request(app).post("/trpc/admin.rescan");
      if (header) req.set("Authorization", header);
      const res = await req.send({});
      expect(res.status).toBe(401);
      expect(res.body.error.message).toBe(message);
    });

    it("is disabled entirely when no admin token is configured", async () => {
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
      const res = await admin("rescan");
      expect(res.status).toBe(401);
    });

    it("blocks a domain, cascading to existing links", async () => {
      const { shortUrl } = (await create("https://login.evil.com/")).body.result.data;

      const res = await admin("blockDomain", { domain: "evil.com", reason: "phishing kit" });

      expect(res.status).toBe(200);
      expect(res.body.result.data).toEqual({ domain: "evil.com", blockedLinks: 1 });
      expect((await request(app).get(`/${shortUrl}`)).status).toBe(410);
      expect((await create("https://evil.com/")).status).toBe(400);

      await admin("unblockDomain", { domain: "evil.com" }).expect(200);
      expect((await create("https://evil.com/")).status).toBe(200);
    });

    it("rejects an invalid domain", async () => {
      const res = await admin("blockDomain", { domain: "https://evil.com/x", reason: "x" });
      expect(res.status).toBe(400);
    });

    it("sets a link status and lists and resolves reports", async () => {
      const { shortUrl } = (await create("https://example.com/")).body.result.data;
      await request(app).post("/trpc/url.report").send({ shortUrl, reason: "spam" });

      const listed = await request(app)
        .get(query("/trpc/admin.listReports", {}))
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`);
      expect(listed.status).toBe(200);
      expect(listed.body.result.data).toHaveLength(1);
      expect(listed.body.result.data[0]).toMatchObject({
        shortUrl,
        reason: "spam",
        status: "open",
      });

      await admin("setLinkStatus", {
        shortUrl,
        status: "blocked",
        reason: "confirmed spam",
      }).expect(200);
      expect((await request(app).get(`/${shortUrl}`)).status).toBe(410);

      const resolved = await admin("resolveReports", { shortUrl });
      expect(resolved.body.result.data).toEqual({ shortUrl, resolved: 1 });
    });

    it("runs a re-scan on demand", async () => {
      threats.failWith = new Error("down");
      const { shortUrl } = (await create("https://later-bad.example/")).body.result.data;
      threats.failWith = null;
      threats.threats.set("https://later-bad.example/", ["MALWARE"]);

      const res = await admin("rescan");

      expect(res.body.result.data).toEqual({ scanned: 1, blocked: 1 });
      expect((await request(app).get(`/${shortUrl}`)).status).toBe(410);
    });
  });
});
