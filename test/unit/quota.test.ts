import { beforeEach, describe, expect, it } from "vitest";
import { QuotaExceededError } from "../../src/utils/errors/app.error.js";
import { createInMemoryService } from "../fakes/in-memory.js";

const owner = { userId: "a".repeat(24), linksPerDay: 2 };

describe("UrlService daily quota", () => {
  let ctx: ReturnType<typeof createInMemoryService>;

  beforeEach(() => {
    ctx = createInMemoryService();
  });

  it("records the owner and counts each link", async () => {
    const link = await ctx.service.createShortUrl("https://example.com", { owner });

    expect(ctx.store.records.get(link.shortUrl)?.ownerId).toBe(owner.userId);
    await expect(ctx.service.quotaUsed(owner.userId)).resolves.toBe(1);
  });

  it("rejects the link past the limit and doesn't count the rejected one", async () => {
    await ctx.service.createShortUrl("https://example.com/1", { owner });
    await ctx.service.createShortUrl("https://example.com/2", { owner });

    await expect(
      ctx.service.createShortUrl("https://example.com/3", { owner }),
    ).rejects.toBeInstanceOf(QuotaExceededError);
    expect(ctx.store.records.size).toBe(2);
    await expect(ctx.service.quotaUsed(owner.userId)).resolves.toBe(2);
  });

  it("gives the unit back when the create fails after consuming it", async () => {
    await ctx.service.createShortUrl("https://example.com", { owner, alias: "taken-one" });

    await expect(
      ctx.service.createShortUrl("https://example.org", { owner, alias: "taken-one" }),
    ).rejects.toThrow();
    await expect(ctx.service.quotaUsed(owner.userId)).resolves.toBe(1);
  });

  it("fails open when the quota store is down", async () => {
    ctx.quota.failing = true;

    for (let i = 0; i < 3; i++) {
      await ctx.service.createShortUrl(`https://example.com/${i}`, { owner });
    }
    expect(ctx.store.records.size).toBe(3);
    await expect(ctx.service.quotaUsed(owner.userId)).resolves.toBe(0);
  });

  it("doesn't count anonymous links", async () => {
    await ctx.service.createShortUrl("https://example.com");
    expect(ctx.quota.counts.size).toBe(0);
  });
});
