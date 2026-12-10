import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createApp } from "../../src/app.js";
import { createInMemoryService, healthyDeps, testSecurity } from "../fakes/in-memory.js";

const ADMIN_TOKEN = "test-admin-token-0123456789abcdef0123";

const query = (path: string, input: unknown) =>
  `${path}?input=${encodeURIComponent(JSON.stringify(input))}`;

const inOneHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

describe("Link lifecycle over HTTP", () => {
  let app: Express;
  let ctx: ReturnType<typeof createInMemoryService>;

  const create = (body: Record<string, unknown>) =>
    request(app).post("/trpc/url.create").send(body);

  const manage = (procedure: string, input: unknown) =>
    request(app)
      .post(`/trpc/links.${procedure}`)
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`)
      .send(input as object);

  const fetchLinks = (procedure: string, input: unknown) =>
    request(app)
      .get(query(`/trpc/links.${procedure}`, input))
      .set("Authorization", `Bearer ${ADMIN_TOKEN}`);

  beforeEach(() => {
    ctx = createInMemoryService();
    app = createApp({
      urlService: ctx.service,
      links: ctx.links,
      accounts: ctx.accounts,
      analytics: ctx.analytics,
      clicks: ctx.clicks,
      moderation: ctx.moderation,
      adminToken: ADMIN_TOKEN,
      health: healthyDeps(),
      security: testSecurity(),
    });
  });

  describe("expiry on create", () => {
    it("accepts an ISO expiry and returns it", async () => {
      const expiresAt = inOneHour();
      const res = await create({ originalUrl: "https://example.com", expiresAt });

      expect(res.status).toBe(200);
      expect(res.body.result.data.expiresAt).toBe(expiresAt);
    });

    it.each([
      ["in the past", "2020-01-01T00:00:00Z"],
      ["too far ahead", "2099-01-01T00:00:00Z"],
      ["without a timezone", "2030-01-01T00:00:00"],
      ["not a date", "tomorrow"],
    ])("rejects an expiry %s with 400", async (_label, expiresAt) => {
      const res = await create({ originalUrl: "https://example.com", expiresAt });
      expect(res.status).toBe(400);
    });

    it("redirects until the expiry, then answers 410 LINK_EXPIRED", async () => {
      const { shortUrl } = (
        await create({ originalUrl: "https://example.com", expiresAt: inOneHour() })
      ).body.result.data;
      await request(app).get(`/${shortUrl}`).expect(302);

      vi.useFakeTimers({ now: Date.now() + 2 * 60 * 60 * 1000, toFake: ["Date"] });
      try {
        const res = await request(app).get(`/${shortUrl}`);
        expect(res.status).toBe(410);
        expect(res.body.code).toBe("LINK_EXPIRED");
        expect(res.headers.location).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("links.* requires the admin token (until user accounts exist)", () => {
    it.each(["get", "list"])("links.%s rejects anonymous callers", async (procedure) => {
      const res = await request(app).get(query(`/trpc/links.${procedure}`, { shortUrl: "abc" }));
      expect(res.status).toBe(401);
    });

    it.each(["update", "delete"])("links.%s rejects anonymous callers", async (procedure) => {
      const res = await request(app)
        .post(`/trpc/links.${procedure}`)
        .send({ shortUrl: "abc", disabled: true });
      expect(res.status).toBe(401);
    });
  });

  describe("links.get and links.list", () => {
    it("returns details", async () => {
      const { shortUrl } = (await create({ originalUrl: "https://example.com/a" })).body.result
        .data;

      const res = await fetchLinks("get", { shortUrl });

      expect(res.status).toBe(200);
      expect(res.body.result.data).toMatchObject({
        shortUrl,
        originalUrl: "https://example.com/a",
        status: "active",
        disabled: false,
        clicks: 0,
      });
    });

    it("paginates with a cursor", async () => {
      for (let i = 0; i < 5; i++) await create({ originalUrl: `https://example.com/${i}` });

      const first = (await fetchLinks("list", { limit: 2 })).body.result.data;
      const second = (await fetchLinks("list", { limit: 2, cursor: first.nextCursor })).body.result
        .data;

      expect(first.items.map((l: { originalUrl: string }) => l.originalUrl)).toEqual([
        "https://example.com/4",
        "https://example.com/3",
      ]);
      expect(second.items.map((l: { originalUrl: string }) => l.originalUrl)).toEqual([
        "https://example.com/2",
        "https://example.com/1",
      ]);
      expect(second.nextCursor).toEqual(expect.any(String));
    });

    it.each([{ limit: 0 }, { limit: 101 }, { status: "deleted" }])(
      "rejects invalid list input %j",
      async (input) => {
        expect((await fetchLinks("list", input)).status).toBe(400);
      },
    );
  });

  describe("links.update", () => {
    it("changes the destination; the next redirect goes to the new one", async () => {
      const { shortUrl } = (await create({ originalUrl: "https://example.com/old" })).body.result
        .data;
      await request(app).get(`/${shortUrl}`).expect(302); // cached

      const res = await manage("update", { shortUrl, originalUrl: "https://example.org/new" });

      expect(res.status).toBe(200);
      const redirect = await request(app).get(`/${shortUrl}`);
      expect(redirect.headers.location).toBe("https://example.org/new");
    });

    it("refuses an unsafe new destination with 400", async () => {
      const { shortUrl } = (await create({ originalUrl: "https://example.com/" })).body.result.data;
      const res = await manage("update", { shortUrl, originalUrl: "http://localhost:8080/" });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain("internal host name");
    });

    it("disabling a link answers 410 LINK_DISABLED; enabling restores it", async () => {
      const { shortUrl } = (await create({ originalUrl: "https://example.com/" })).body.result.data;

      await manage("update", { shortUrl, disabled: true }).expect(200);
      const off = await request(app).get(`/${shortUrl}`);
      expect(off.status).toBe(410);
      expect(off.body.code).toBe("LINK_DISABLED");

      await manage("update", { shortUrl, disabled: false }).expect(200);
      await request(app).get(`/${shortUrl}`).expect(302);
    });

    it("rejects an update with nothing to change", async () => {
      const res = await manage("update", { shortUrl: "abc" });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain("Nothing to update");
    });
  });

  describe("links.delete", () => {
    it("soft-deletes: redirects 404, the code can't be re-registered", async () => {
      const { shortUrl } = (await create({ originalUrl: "https://example.com/", alias: "promo" }))
        .body.result.data;

      await manage("delete", { shortUrl }).expect(200);

      await request(app).get(`/${shortUrl}`).expect(404);
      const again = await create({ originalUrl: "https://example.com/", alias: "promo" });
      expect(again.status).toBe(409);
      expect((await manage("delete", { shortUrl })).status).toBe(404);
    });
  });

  it("negative caching: an unknown code hits the store once", async () => {
    const findSpy = vi.spyOn(ctx.store, "findByShortUrl");

    await request(app).get("/nothere").expect(404);
    await request(app).get("/nothere").expect(404);

    expect(findSpy).toHaveBeenCalledTimes(1);
  });
});
