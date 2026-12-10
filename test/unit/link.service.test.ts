import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BadRequestError,
  ConflictError,
  LinkBlockedError,
  LinkDisabledError,
  LinkExpiredError,
  NotFoundError,
  UnsafeUrlError,
} from "../../src/utils/errors/app.error.js";
import { createInMemoryService, FakeThreatChecker, TEST_BASE_URL } from "../fakes/in-memory.js";

const ADMIN = { isAdmin: true } as const;

const inOneHour = () => new Date(Date.now() + 60 * 60 * 1000);

describe("UrlService expiry, disabled links and negative caching", () => {
  let ctx: ReturnType<typeof createInMemoryService>;

  beforeEach(() => {
    ctx = createInMemoryService();
  });

  it("stores the expiry and returns it on create", async () => {
    const expiresAt = inOneHour();
    const link = await ctx.service.createShortUrl("https://example.com", { expiresAt });

    expect(link.expiresAt).toEqual(expiresAt);
    expect(ctx.store.records.get(link.shortUrl)?.expiresAt).toEqual(expiresAt);
    await expect(ctx.service.getOriginalUrl(link.shortUrl)).resolves.toMatchObject({
      originalUrl: "https://example.com",
    });
  });

  it("answers LinkExpiredError once the expiry has passed, from the cache too", async () => {
    vi.useFakeTimers({ now: new Date("2027-01-01T00:00:00Z"), toFake: ["Date"] });
    try {
      const { shortUrl } = await ctx.service.createShortUrl("https://example.com", {
        expiresAt: new Date("2027-01-01T01:00:00Z"),
      });
      expect(ctx.cache.mappings.has(shortUrl)).toBe(true);

      vi.setSystemTime(new Date("2027-01-01T01:00:00Z"));
      await expect(ctx.service.getOriginalUrl(shortUrl)).rejects.toBeInstanceOf(LinkExpiredError);

      ctx.cache.mappings.clear(); // and from the store
      await expect(ctx.service.getOriginalUrl(shortUrl)).rejects.toBeInstanceOf(LinkExpiredError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a blocked link as blocked even if it also expired", async () => {
    const { shortUrl } = await ctx.service.createShortUrl("https://example.com", {
      expiresAt: inOneHour(),
    });
    await ctx.moderation.setLinkStatus(shortUrl, "blocked", "phishing");
    ctx.store.records.get(shortUrl)!.expiresAt = new Date(Date.now() - 1000);

    await expect(ctx.service.getOriginalUrl(shortUrl)).rejects.toBeInstanceOf(LinkBlockedError);
  });

  it("caches a miss, so repeated lookups of an unknown code skip the store", async () => {
    const findSpy = vi.spyOn(ctx.store, "findByShortUrl");

    await expect(ctx.service.getOriginalUrl("nope123")).rejects.toBeInstanceOf(NotFoundError);
    await expect(ctx.service.getOriginalUrl("nope123")).rejects.toBeInstanceOf(NotFoundError);

    expect(findSpy).toHaveBeenCalledTimes(1);
    expect(ctx.cache.notFound.has("nope123")).toBe(true);
  });

  it("creating a link replaces a cached miss for that code", async () => {
    await ctx.service.getOriginalUrl("launch").catch(() => {});
    expect(ctx.cache.notFound.has("launch")).toBe(true);

    await ctx.service.createShortUrl("https://example.com", { alias: "launch" });

    await expect(ctx.service.getOriginalUrl("launch")).resolves.toMatchObject({
      originalUrl: "https://example.com",
    });
  });

  it("still answers 404 when the negative cache write fails", async () => {
    vi.spyOn(ctx.cache, "setNotFound").mockRejectedValue(new Error("redis down"));
    await expect(ctx.service.getOriginalUrl("nope123")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("LinkService", () => {
  let ctx: ReturnType<typeof createInMemoryService>;
  let threats: FakeThreatChecker;

  beforeEach(() => {
    threats = new FakeThreatChecker();
    ctx = createInMemoryService({ threatChecker: threats });
  });

  const create = async (url: string, alias?: string) =>
    (await ctx.service.createShortUrl(url, { alias })).shortUrl;

  describe("get", () => {
    it("returns the link's details", async () => {
      const code = await create("https://example.com/a", "details");
      await ctx.store.incrementClicks(code);

      await expect(ctx.links.get(ADMIN, code)).resolves.toMatchObject({
        shortUrl: "details",
        fullUrl: `${TEST_BASE_URL}/details`,
        originalUrl: "https://example.com/a",
        domain: "example.com",
        status: "active",
        disabled: false,
        expiresAt: null,
        clicks: 1,
      });
    });

    it("404s for unknown and deleted links", async () => {
      await expect(ctx.links.get(ADMIN, "nope")).rejects.toBeInstanceOf(NotFoundError);
      const code = await create("https://example.com");
      await ctx.links.delete(ADMIN, code);
      await expect(ctx.links.get(ADMIN, code)).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe("list", () => {
    it("pages through all links newest first, with no duplicates or gaps", async () => {
      const codes = [];
      for (let i = 0; i < 7; i++) codes.push(await create(`https://example.com/${i}`));

      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await ctx.links.list(ADMIN, { limit: 3, cursor });
        seen.push(...page.items.map((link) => link.shortUrl));
        cursor = page.nextCursor ?? undefined;
        pages++;
      } while (cursor);

      expect(pages).toBe(3);
      expect(seen).toEqual([...codes].reverse());
    });

    it("returns no cursor when the last page is exactly full", async () => {
      for (let i = 0; i < 3; i++) await create(`https://example.com/${i}`);
      expect((await ctx.links.list(ADMIN, { limit: 3 })).nextCursor).toBeNull();
    });

    it("filters by status and by domain (including subdomains)", async () => {
      await create("https://example.com/a");
      await create("https://docs.example.com/b");
      await create("https://other.org/c");
      await create("https://invoice.zip/d"); // flagged

      const byDomain = await ctx.links.list(ADMIN, { limit: 10, domain: "Example.com" });
      expect(byDomain.items.map((l) => l.originalUrl).sort()).toEqual([
        "https://docs.example.com/b",
        "https://example.com/a",
      ]);

      const flagged = await ctx.links.list(ADMIN, { limit: 10, status: "flagged" });
      expect(flagged.items.map((l) => l.originalUrl)).toEqual(["https://invoice.zip/d"]);
    });

    it("leaves deleted links out", async () => {
      const code = await create("https://example.com/a");
      await create("https://example.com/b");
      await ctx.links.delete(ADMIN, code);

      const page = await ctx.links.list(ADMIN, { limit: 10 });
      expect(page.items.map((l) => l.shortUrl)).not.toContain(code);
      expect(page.items).toHaveLength(1);
    });

    it("rejects a malformed cursor and an invalid domain", async () => {
      await expect(ctx.links.list(ADMIN, { limit: 10, cursor: "garbage" })).rejects.toBeInstanceOf(
        BadRequestError,
      );
      await expect(
        ctx.links.list(ADMIN, { limit: 10, domain: "not a domain" }),
      ).rejects.toBeInstanceOf(BadRequestError);
    });
  });

  describe("update", () => {
    it("changes the destination and evicts the cached one", async () => {
      const code = await create("https://example.com/old");
      expect(ctx.cache.mappings.has(code)).toBe(true);

      const updated = await ctx.links.update(ADMIN, code, {
        originalUrl: "https://example.org/new",
      });

      expect(updated).toMatchObject({
        originalUrl: "https://example.org/new",
        domain: "example.org",
      });
      expect(ctx.cache.mappings.has(code)).toBe(false);
      await expect(ctx.service.getOriginalUrl(code)).resolves.toMatchObject({
        originalUrl: "https://example.org/new",
      });
    });

    it("re-checks a new destination: unsafe is refused and nothing changes (bait and switch)", async () => {
      const code = await create("https://example.com/promo");
      threats.threats.set("https://phish.example/login", ["SOCIAL_ENGINEERING"]);

      await expect(
        ctx.links.update(ADMIN, code, { originalUrl: "https://phish.example/login" }),
      ).rejects.toBeInstanceOf(UnsafeUrlError);
      await expect(
        ctx.links.update(ADMIN, code, { originalUrl: "http://169.254.169.254/" }),
      ).rejects.toBeInstanceOf(UnsafeUrlError);

      expect(ctx.store.records.get(code)?.originalUrl).toBe("https://example.com/promo");
    });

    it("flags a link moved to a suspicious destination", async () => {
      const code = await create("https://example.com/");

      const updated = await ctx.links.update(ADMIN, code, {
        originalUrl: "https://invoice.zip/pay",
      });

      expect(updated.status).toBe("flagged");
      expect(updated.statusReason).toBe('Top-level domain ".zip" is frequently used for abuse');
    });

    it("never lowers a status: a reported link stays flagged after a destination change", async () => {
      const code = await create("https://example.com/");
      await ctx.moderation.setLinkStatus(code, "flagged", "Reported by 3 users, pending review");

      const updated = await ctx.links.update(ADMIN, code, { originalUrl: "https://example.org/" });

      expect(updated.status).toBe("flagged");
      expect(updated.statusReason).toBe("Reported by 3 users, pending review");
    });

    it("refuses to edit a blocked link", async () => {
      const code = await create("https://example.com/");
      await ctx.moderation.setLinkStatus(code, "blocked", "phishing");

      await expect(ctx.links.update(ADMIN, code, { disabled: false })).rejects.toBeInstanceOf(
        LinkBlockedError,
      );
    });

    it("does not overwrite a block that lands between read and write", async () => {
      const code = await create("https://example.com/");
      const findDetails = ctx.store.findDetails.bind(ctx.store);
      vi.spyOn(ctx.store, "findDetails").mockImplementationOnce(async (shortUrl) => {
        const snapshot = await findDetails(shortUrl);
        await ctx.moderation.setLinkStatus(code, "blocked", "phishing"); // concurrent admin action
        return snapshot;
      });

      await expect(
        ctx.links.update(ADMIN, code, { originalUrl: "https://example.org/" }),
      ).rejects.toBeInstanceOf(ConflictError);
      expect(ctx.store.records.get(code)).toMatchObject({
        status: "blocked",
        originalUrl: "https://example.com/",
      });
    });

    it("disables and re-enables a link", async () => {
      const code = await create("https://example.com/");

      await ctx.links.update(ADMIN, code, { disabled: true });
      await expect(ctx.service.getOriginalUrl(code)).rejects.toBeInstanceOf(LinkDisabledError);

      await ctx.links.update(ADMIN, code, { disabled: false });
      await expect(ctx.service.getOriginalUrl(code)).resolves.toBeDefined();
    });

    it("sets and clears the expiry", async () => {
      const code = await create("https://example.com/");
      const expiresAt = inOneHour();

      expect((await ctx.links.update(ADMIN, code, { expiresAt })).expiresAt).toEqual(expiresAt);
      expect((await ctx.links.update(ADMIN, code, { expiresAt: null })).expiresAt).toBeNull();
    });

    it("404s for unknown and deleted links", async () => {
      await expect(ctx.links.update(ADMIN, "nope", { disabled: true })).rejects.toBeInstanceOf(
        NotFoundError,
      );
    });
  });

  describe("delete", () => {
    it("soft-deletes: the link 404s, the cache is evicted, the code stays taken", async () => {
      const code = await create("https://example.com/", "spring-sale");

      await expect(ctx.links.delete(ADMIN, code)).resolves.toEqual({
        shortUrl: code,
        deleted: true,
      });

      expect(ctx.cache.mappings.has(code)).toBe(false);
      await expect(ctx.service.getOriginalUrl(code)).rejects.toBeInstanceOf(NotFoundError);
      // Nobody can re-register the alias and inherit its traffic.
      await expect(
        ctx.service.createShortUrl("https://evil.example/", { alias: "spring-sale" }),
      ).rejects.toMatchObject({ code: "ALIAS_TAKEN" });
    });

    it("can't be reported or deleted twice", async () => {
      const code = await create("https://example.com/");
      await ctx.links.delete(ADMIN, code);

      await expect(ctx.links.delete(ADMIN, code)).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        ctx.moderation.report({ shortUrl: code, reason: "spam", reporterIp: "1.1.1.1" }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  it("re-scans skip deleted and expired links", async () => {
    threats.failWith = new Error("down"); // created unscanned
    const live = await create("https://example.com/live");
    const deleted = await create("https://example.com/deleted");
    const expired = await create("https://example.com/expired");
    threats.failWith = null;
    await ctx.links.delete(ADMIN, deleted);
    ctx.store.records.get(expired)!.expiresAt = new Date(Date.now() - 1000);

    await expect(ctx.moderation.rescan()).resolves.toEqual({ scanned: 1, blocked: 0 });
    expect(threats.calls.at(-1)).toEqual(["https://example.com/live"]);
    expect(ctx.store.records.get(live)?.lastScannedAt).toBeInstanceOf(Date);
  });
});
