import { beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeDomain } from "../../src/services/moderation.service.js";
import { BadRequestError, NotFoundError } from "../../src/utils/errors/app.error.js";
import { createInMemoryService, FakeThreatChecker } from "../fakes/in-memory.js";

describe("ModerationService", () => {
  let threats: FakeThreatChecker;
  let ctx: ReturnType<typeof createInMemoryService>;

  beforeEach(() => {
    threats = new FakeThreatChecker();
    ctx = createInMemoryService({ threatChecker: threats, reportsToFlag: 3 });
  });

  const create = async (url: string) => (await ctx.service.createShortUrl(url)).shortUrl;
  const report = (shortUrl: string, reporterIp: string) =>
    ctx.moderation.report({ shortUrl, reason: "phishing", reporterIp });

  describe("report", () => {
    it("rejects reports for unknown links", async () => {
      await expect(report("nope", "1.1.1.1")).rejects.toBeInstanceOf(NotFoundError);
    });

    it("counts one report per reporter and stores only a keyed hash of the IP", async () => {
      const code = await create("https://example.com/");

      await expect(report(code, "203.0.113.7")).resolves.toEqual({ received: true });
      await expect(report(code, "203.0.113.7")).resolves.toEqual({ received: true });

      expect(ctx.moderationStore.reports).toHaveLength(1);
      const { reporterHash } = ctx.moderationStore.reports[0];
      expect(reporterHash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(ctx.moderationStore.reports)).not.toContain("203.0.113.7");
    });

    it("flags the link and evicts it from the cache at the threshold of distinct reporters", async () => {
      const code = await create("https://example.com/");
      await report(code, "1.1.1.1");
      await report(code, "2.2.2.2");
      expect(ctx.store.statusOf(code)).toBe("active");
      expect(ctx.cache.mappings.has(code)).toBe(true);

      await report(code, "3.3.3.3");

      expect(ctx.store.statusOf(code)).toBe("flagged");
      expect(ctx.store.records.get(code)?.statusReason).toBe("Reported by 3 users, pending review");
      expect(ctx.cache.mappings.has(code)).toBe(false);
    });

    it("never auto-blocks, however many reports arrive", async () => {
      const code = await create("https://example.com/");
      for (let i = 1; i <= 20; i++) await report(code, `10.0.0.${i}`);
      expect(ctx.store.statusOf(code)).toBe("flagged");
    });

    it("does not touch links an admin already blocked", async () => {
      const code = await create("https://example.com/");
      await ctx.moderation.setLinkStatus(code, "blocked", "manual");
      for (let i = 1; i <= 3; i++) await report(code, `10.0.0.${i}`);
      expect(ctx.store.statusOf(code)).toBe("blocked");
    });
  });

  describe("blockDomain", () => {
    it("blocks existing links on the domain and its subdomains and evicts them", async () => {
      const apex = await create("https://evil.com/a");
      const sub = await create("https://login.evil.com/b");
      const other = await create("https://notevil.com/c");

      const result = await ctx.moderation.blockDomain(" Evil.COM. ", "phishing");

      expect(result).toEqual({ domain: "evil.com", blockedLinks: 2 });
      expect(ctx.store.statusOf(apex)).toBe("blocked");
      expect(ctx.store.statusOf(sub)).toBe("blocked");
      expect(ctx.store.statusOf(other)).toBe("active");
      expect(ctx.cache.mappings.has(apex)).toBe(false);
      expect(ctx.cache.mappings.has(other)).toBe(true);
    });

    it("prevents new links to the domain", async () => {
      await ctx.moderation.blockDomain("evil.com", "phishing");
      await expect(create("https://cdn.evil.com/x")).rejects.toMatchObject({
        code: "UNSAFE_URL",
      });
    });

    it("still succeeds if cache eviction fails (the entry expires anyway)", async () => {
      await create("https://evil.com/a");
      vi.spyOn(ctx.cache, "deleteUrlMapping").mockRejectedValue(new Error("redis down"));
      await expect(ctx.moderation.blockDomain("evil.com", "x")).resolves.toMatchObject({
        blockedLinks: 1,
      });
    });
  });

  describe("unblockDomain", () => {
    it("allows new links again but keeps existing blocked links blocked", async () => {
      const code = await create("https://evil.com/a");
      await ctx.moderation.blockDomain("evil.com", "x");

      await expect(ctx.moderation.unblockDomain("evil.com")).resolves.toEqual({
        domain: "evil.com",
      });

      expect(ctx.store.statusOf(code)).toBe("blocked");
      await expect(create("https://evil.com/b")).resolves.toBeDefined();
    });

    it("404s for a domain that is not blocked", async () => {
      await expect(ctx.moderation.unblockDomain("example.com")).rejects.toBeInstanceOf(
        NotFoundError,
      );
    });
  });

  describe("setLinkStatus", () => {
    it("404s for an unknown link", async () => {
      await expect(ctx.moderation.setLinkStatus("nope", "blocked")).rejects.toBeInstanceOf(
        NotFoundError,
      );
    });

    it("unblocking clears the reason and makes the link redirect again", async () => {
      const code = await create("https://example.com/");
      await ctx.moderation.setLinkStatus(code, "blocked", "mistake");
      await ctx.moderation.setLinkStatus(code, "active");

      expect(ctx.store.records.get(code)?.statusReason).toBeUndefined();
      await expect(ctx.service.getOriginalUrl(code)).resolves.toMatchObject({ status: "active" });
    });
  });

  describe("reports admin", () => {
    it("lists open reports and resolves them", async () => {
      const code = await create("https://example.com/");
      await report(code, "1.1.1.1");
      await report(code, "2.2.2.2");

      const open = await ctx.moderation.listReports("open", 50);
      expect(open).toHaveLength(2);
      expect(open[0]).not.toHaveProperty("reporterHash");

      await expect(ctx.moderation.resolveReports(code)).resolves.toEqual({
        shortUrl: code,
        resolved: 2,
      });
      expect(await ctx.moderation.listReports("open", 50)).toEqual([]);
    });
  });

  describe("rescan", () => {
    it("blocks links whose destination turned malicious and marks all as scanned", async () => {
      threats.failWith = new Error("down"); // links are created unscanned
      const good = await create("https://good.example/");
      const bad = await create("https://bad.example/");
      threats.failWith = null;
      threats.threats.set("https://bad.example/", ["SOCIAL_ENGINEERING"]);

      await expect(ctx.moderation.rescan()).resolves.toEqual({ scanned: 2, blocked: 1 });

      expect(ctx.store.statusOf(good)).toBe("active");
      expect(ctx.store.statusOf(bad)).toBe("blocked");
      expect(ctx.store.records.get(bad)?.statusReason).toBe(
        "Flagged by Google Safe Browsing: SOCIAL_ENGINEERING",
      );
      expect(ctx.cache.mappings.has(bad)).toBe(false);
      expect(ctx.store.records.get(good)?.lastScannedAt).toBeInstanceOf(Date);

      // Recently scanned links are not due again.
      await expect(ctx.moderation.rescan()).resolves.toEqual({ scanned: 0, blocked: 0 });
    });

    it("is a no-op without a reputation checker", async () => {
      const offline = createInMemoryService({ threatChecker: null });
      await offline.service.createShortUrl("https://example.com/");
      await expect(offline.moderation.rescan()).resolves.toEqual({ scanned: 0, blocked: 0 });
    });
  });
});

describe("normalizeDomain", () => {
  it("trims, lowercases and drops a trailing dot", () => {
    expect(normalizeDomain("  Example.COM. ")).toBe("example.com");
  });

  it.each(["", "https://example.com", "exa mple.com", "example.com/path", "-bad.com"])(
    "rejects %j",
    (input) => {
      expect(() => normalizeDomain(input)).toThrow(BadRequestError);
    },
  );
});
