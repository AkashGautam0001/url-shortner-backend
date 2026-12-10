import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createApp } from "../../src/app.js";
import type { RateLimitConfig } from "../../src/middlewares/rate-limit.middleware.js";
import { createInMemoryService, healthyDeps, testSecurity } from "../fakes/in-memory.js";

const ADMIN_TOKEN = "test-admin-token-0123456789abcdef0123";

const query = (path: string, input: unknown) =>
  `${path}?input=${encodeURIComponent(JSON.stringify(input))}`;

describe("Authentication and multi-tenancy over HTTP", () => {
  let app: Express;
  let ctx: ReturnType<typeof createInMemoryService>;

  const build = (
    options: {
      anonymousLinks?: boolean;
      dailyLinkQuota?: number;
      rateLimits?: RateLimitConfig;
    } = {},
  ) => {
    app = createApp({
      urlService: ctx.service,
      links: ctx.links,
      accounts: ctx.accounts,
      analytics: ctx.analytics,
      clicks: ctx.clicks,
      moderation: ctx.moderation,
      adminToken: ADMIN_TOKEN,
      anonymousLinks: options.anonymousLinks,
      dailyLinkQuota: options.dailyLinkQuota,
      health: healthyDeps(),
      security: testSecurity(options.rateLimits ? { rateLimits: options.rateLimits } : {}),
    });
  };

  const post = (procedure: string, body: unknown, key?: string) => {
    const req = request(app).post(`/trpc/${procedure}`);
    if (key) req.set("Authorization", `Bearer ${key}`);
    return req.send(body as object);
  };

  const get = (procedure: string, input: unknown, key?: string) => {
    const req = request(app).get(query(`/trpc/${procedure}`, input));
    if (key) req.set("Authorization", `Bearer ${key}`);
    return req;
  };

  /** Creates a user through the admin API, as an operator would; returns their key. */
  const signUp = async (email: string, extra: Record<string, unknown> = {}) => {
    const res = await post("admin.createUser", { email, ...extra }, ADMIN_TOKEN);
    expect(res.status).toBe(200);
    return res.body.result.data as { user: { id: string }; apiKey: { apiKey: string; id: string } };
  };

  beforeEach(() => {
    ctx = createInMemoryService();
    build();
  });

  describe("credentials", () => {
    it("lets the admin token create users and returns their first key once", async () => {
      const { user, apiKey } = await signUp("ada@example.com");

      expect(apiKey.apiKey).toMatch(/^ush_[0-9a-f]{12}_/);
      const me = await get("account.me", undefined, apiKey.apiKey);
      expect(me.status).toBe(200);
      expect(me.body.result.data.user).toMatchObject({ id: user.id, email: "ada@example.com" });
    });

    it("rejects a duplicate email with 409", async () => {
      await signUp("ada@example.com");
      const res = await post("admin.createUser", { email: "ADA@example.com" }, ADMIN_TOKEN);
      expect(res.status).toBe(409);
    });

    it("rejects an invalid key with 401 even on public procedures", async () => {
      const res = await post(
        "url.create",
        { originalUrl: "https://example.com" },
        `ush_${"0".repeat(12)}_${"A".repeat(43)}`,
      );
      expect(res.status).toBe(401);
      expect(ctx.store.records.size).toBe(0);
    });

    it("rejects a revoked key with 401", async () => {
      const { apiKey } = await signUp("ada@example.com");
      await post("account.revokeKey", { keyId: apiKey.id }, apiKey.apiKey).expect(200);

      const res = await get("links.list", {}, apiKey.apiKey);
      expect(res.status).toBe(401);
    });

    it("rejects a suspended user's keys with 403", async () => {
      const { user, apiKey } = await signUp("ada@example.com");
      await post(
        "admin.setUserStatus",
        { userId: user.id, status: "suspended" },
        ADMIN_TOKEN,
      ).expect(200);

      const res = await get("links.list", {}, apiKey.apiKey);
      expect(res.status).toBe(403);
      expect(res.body.error.message).toBe("This account is suspended");
    });

    it("requires a key for link management", async () => {
      expect((await get("links.list", {})).status).toBe(401);
    });
  });

  describe("ownership", () => {
    it("lists only the caller's links; admins see all", async () => {
      const ada = await signUp("ada@example.com");
      const bob = await signUp("bob@example.com");
      await post("url.create", { originalUrl: "https://ada.example" }, ada.apiKey.apiKey);
      await post("url.create", { originalUrl: "https://bob.example" }, bob.apiKey.apiKey);
      await post("url.create", { originalUrl: "https://anon.example" });

      const mine = await get("links.list", {}, ada.apiKey.apiKey);
      expect(
        mine.body.result.data.items.map((l: { originalUrl: string }) => l.originalUrl),
      ).toEqual(["https://ada.example"]);
      expect(mine.body.result.data.items[0].ownerId).toBe(ada.user.id);

      const all = await get("links.list", {}, ADMIN_TOKEN);
      expect(all.body.result.data.items).toHaveLength(3);
    });

    it("answers 404, not 403, for another user's link, and can't change or delete it", async () => {
      const ada = await signUp("ada@example.com");
      const bob = await signUp("bob@example.com");
      const { shortUrl } = (
        await post("url.create", { originalUrl: "https://ada.example" }, ada.apiKey.apiKey)
      ).body.result.data;

      expect((await get("links.get", { shortUrl }, bob.apiKey.apiKey)).status).toBe(404);
      expect(
        (await post("links.update", { shortUrl, disabled: true }, bob.apiKey.apiKey)).status,
      ).toBe(404);
      expect((await post("links.delete", { shortUrl }, bob.apiKey.apiKey)).status).toBe(404);

      await request(app).get(`/${shortUrl}`).expect(302);
      expect((await get("links.get", { shortUrl }, ada.apiKey.apiKey)).status).toBe(200);
    });

    it("gives admin-role users the admin API and every link", async () => {
      const root = await signUp("root@example.com", { role: "admin" });
      const ada = await signUp("ada@example.com");
      const { shortUrl } = (
        await post("url.create", { originalUrl: "https://ada.example" }, ada.apiKey.apiKey)
      ).body.result.data;

      expect((await get("links.get", { shortUrl }, root.apiKey.apiKey)).status).toBe(200);
      expect((await get("admin.getUser", { userId: ada.user.id }, root.apiKey.apiKey)).status).toBe(
        200,
      );
      expect((await get("admin.getUser", { userId: root.user.id }, ada.apiKey.apiKey)).status).toBe(
        403,
      );
    });
  });

  describe("scopes", () => {
    it("enforces scopes and forbids granting more than the key has", async () => {
      const { apiKey } = await signUp("ada@example.com");
      const readOnly = (
        await post(
          "account.createKey",
          { name: "dashboard", scopes: ["links:read"] },
          apiKey.apiKey,
        )
      ).body.result.data.apiKey as string;

      expect((await get("links.list", {}, readOnly)).status).toBe(200);
      expect(
        (await post("url.create", { originalUrl: "https://example.com" }, readOnly)).status,
      ).toBe(403);
      expect((await get("account.listKeys", undefined, readOnly)).status).toBe(403);
    });

    it("lists keys without their secrets", async () => {
      const { apiKey } = await signUp("ada@example.com");
      const res = await get("account.listKeys", undefined, apiKey.apiKey);

      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain(apiKey.apiKey);
    });
  });

  describe("anonymous links", () => {
    it("can be turned off, while keyed creation keeps working", async () => {
      build({ anonymousLinks: false });
      const { apiKey } = await signUp("ada@example.com");

      expect((await post("url.create", { originalUrl: "https://example.com" })).status).toBe(401);
      expect(
        (await post("url.create", { originalUrl: "https://example.com" }, apiKey.apiKey)).status,
      ).toBe(200);
    });
  });

  describe("quotas and rate limits", () => {
    it("answers 429 QUOTA_EXCEEDED past the daily quota and reports usage", async () => {
      build({ dailyLinkQuota: 2 });
      const { apiKey } = await signUp("ada@example.com");
      for (const n of [1, 2]) {
        await post("url.create", { originalUrl: `https://example.com/${n}` }, apiKey.apiKey).expect(
          200,
        );
      }

      const res = await post("url.create", { originalUrl: "https://example.com/3" }, apiKey.apiKey);
      expect(res.status).toBe(429);
      expect(res.body.error.data.appCode ?? res.body.error.message).toMatch(/QUOTA_EXCEEDED|quota/);

      const me = await get("account.me", undefined, apiKey.apiKey);
      expect(me.body.result.data.quota).toEqual({ linksPerDay: 2, usedToday: 2 });
    });

    it("honours a per-user linksPerDay override", async () => {
      build({ dailyLinkQuota: 100 });
      const { apiKey } = await signUp("ada@example.com", { linksPerDay: 1 });
      await post("url.create", { originalUrl: "https://example.com/1" }, apiKey.apiKey).expect(200);
      expect(
        (await post("url.create", { originalUrl: "https://example.com/2" }, apiKey.apiKey)).status,
      ).toBe(429);
    });

    it("counts keyed requests per user (shared by all their keys), not per IP", async () => {
      build({
        rateLimits: {
          createPerMinute: 1_000,
          apiPerMinute: 1_000,
          redirectPerMinute: 1_000,
          userApiPerMinute: 2,
        },
      });
      const ada = await signUp("ada@example.com");
      const second = (
        await post(
          "account.createKey",
          { name: "second", scopes: ["links:read"] },
          ada.apiKey.apiKey,
        )
      ).body.result.data.apiKey as string;
      const bob = await signUp("bob@example.com");

      // createKey above was ada's first request on the api budget.
      expect((await get("links.list", {}, second)).status).toBe(200);
      expect((await get("links.list", {}, ada.apiKey.apiKey)).status).toBe(429);
      // Same IP, different user: own budget.
      expect((await get("links.list", {}, bob.apiKey.apiKey)).status).toBe(200);
    });
  });
});
