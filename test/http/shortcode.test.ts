import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createApp } from "../../src/app.js";
import {
  createInMemoryService,
  healthyDeps,
  TEST_BASE_URL,
  testSecurity,
} from "../fakes/in-memory.js";

describe("Short codes and aliases over HTTP", () => {
  let app: Express;
  let ctx: ReturnType<typeof createInMemoryService>;

  const create = (body: { originalUrl: string; alias?: string }) =>
    request(app).post("/trpc/url.create").send(body);

  beforeEach(() => {
    ctx = createInMemoryService();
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
  });

  it("generated codes are unique 7-character codes", async () => {
    const codes = [];
    for (let i = 0; i < 5; i++) {
      codes.push((await create({ originalUrl: `https://example.com/${i}` })).body.result.data);
    }
    for (const { shortUrl } of codes) expect(shortUrl).toMatch(/^[0-9a-zA-Z]{7}$/);
    expect(new Set(codes.map((c) => c.shortUrl)).size).toBe(5);
  });

  it("creates a link with a custom alias and redirects it", async () => {
    const res = await create({ originalUrl: "https://example.com/launch", alias: "launch-2027" });

    expect(res.status).toBe(200);
    expect(res.body.result.data).toMatchObject({
      shortUrl: "launch-2027",
      fullUrl: `${TEST_BASE_URL}/launch-2027`,
    });

    const redirect = await request(app).get("/launch-2027");
    expect(redirect.status).toBe(302);
    expect(redirect.headers.location).toBe("https://example.com/launch");
  });

  it("returns 409 CONFLICT when the alias is taken", async () => {
    await create({ originalUrl: "https://example.com/a", alias: "promo" }).expect(200);

    const res = await create({ originalUrl: "https://example.com/b", alias: "promo" });

    expect(res.status).toBe(409);
    expect(res.body.error.data.code).toBe("CONFLICT");
    expect(res.body.error.message).toBe("This alias is not available");
  });

  it("returns 409 for a reserved route name, whatever the case", async () => {
    const res = await create({ originalUrl: "https://example.com", alias: "Health" });
    expect(res.status).toBe(409);
  });

  it("returns 400 for an alias with invalid characters", async () => {
    const res = await create({ originalUrl: "https://example.com", alias: "../admin" });
    expect(res.status).toBe(400);
    expect(res.body.error.data.code).toBe("BAD_REQUEST");
  });

  it("aliases are case-sensitive, like generated codes", async () => {
    await create({ originalUrl: "https://example.com/lower", alias: "sale" }).expect(200);
    await create({ originalUrl: "https://example.com/upper", alias: "SALE" }).expect(200);

    expect((await request(app).get("/SALE")).headers.location).toBe("https://example.com/upper");
  });
});
