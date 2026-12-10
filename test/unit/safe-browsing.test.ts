import { describe, expect, it, vi } from "vitest";
import { GoogleSafeBrowsingChecker, type VerdictCache } from "../../src/safety/safe-browsing.js";

const API_KEY = "test-api-key-secret";

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const match = (url: string, threatType: string) => ({ threatType, threat: { url } });

class MapCache implements VerdictCache {
  readonly entries = new Map<string, { value: string; ttl: number }>();
  async get(key: string) {
    return this.entries.get(key)?.value ?? null;
  }
  async set(key: string, value: string, ttl: number) {
    this.entries.set(key, { value, ttl });
  }
}

const requestBody = (fetchFn: ReturnType<typeof vi.fn>, call = 0) =>
  JSON.parse((fetchFn.mock.calls[call][1] as RequestInit).body as string) as {
    threatInfo: { threatTypes: string[]; threatEntries: { url: string }[] };
  };

describe("GoogleSafeBrowsingChecker", () => {
  it("sends one lookup and returns threat types per URL", async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse({
        matches: [
          match("https://bad.example/", "MALWARE"),
          match("https://bad.example/", "SOCIAL_ENGINEERING"),
        ],
      }),
    );
    const checker = new GoogleSafeBrowsingChecker({ apiKey: API_KEY, fetchFn });

    const result = await checker.check(["https://bad.example/", "https://good.example/"]);

    expect(result).toEqual(new Map([["https://bad.example/", ["MALWARE", "SOCIAL_ENGINEERING"]]]));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://safebrowsing.googleapis.com/v4/threatMatches:find?key=${API_KEY}`);
    expect(init.method).toBe("POST");
    expect(requestBody(fetchFn).threatInfo.threatTypes).toContain("SOCIAL_ENGINEERING");
    expect(requestBody(fetchFn).threatInfo.threatEntries).toEqual([
      { url: "https://bad.example/" },
      { url: "https://good.example/" },
    ]);
  });

  it("treats a response without matches as clean", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({}));
    const checker = new GoogleSafeBrowsingChecker({ apiKey: API_KEY, fetchFn });
    expect(await checker.check(["https://good.example/"])).toEqual(new Map());
  });

  it("splits large requests into batches of 500 and de-duplicates URLs", async () => {
    const fetchFn = vi.fn().mockImplementation(async () => jsonResponse({}));
    const checker = new GoogleSafeBrowsingChecker({ apiKey: API_KEY, fetchFn });
    const urls = Array.from({ length: 1_200 }, (_, i) => `https://site${i}.example/`);

    await checker.check([...urls, urls[0]]);

    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(requestBody(fetchFn, 0).threatInfo.threatEntries).toHaveLength(500);
    expect(requestBody(fetchFn, 2).threatInfo.threatEntries).toHaveLength(200);
  });

  it("caches verdicts: threats for an hour, clean results for 5 minutes", async () => {
    const cache = new MapCache();
    const fetchFn = vi
      .fn()
      .mockResolvedValue(jsonResponse({ matches: [match("https://bad.example/", "MALWARE")] }));
    const checker = new GoogleSafeBrowsingChecker({ apiKey: API_KEY, fetchFn, cache });

    await checker.check(["https://bad.example/", "https://good.example/"]);
    const second = await checker.check(["https://bad.example/", "https://good.example/"]);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(second).toEqual(new Map([["https://bad.example/", ["MALWARE"]]]));
    expect([...cache.entries.values()].map((e) => e.ttl).sort()).toEqual([300, 3600]);
    // Keys are hashes: the cache never stores raw URLs.
    for (const key of cache.entries.keys()) expect(key).toMatch(/^sb:[0-9a-f]{64}$/);
  });

  it("keeps working when the cache fails", async () => {
    const cache: VerdictCache = {
      get: () => Promise.reject(new Error("redis down")),
      set: () => Promise.reject(new Error("redis down")),
    };
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({}));
    const checker = new GoogleSafeBrowsingChecker({ apiKey: API_KEY, fetchFn, cache });

    await expect(checker.check(["https://good.example/"])).resolves.toEqual(new Map());
  });

  it("throws on an HTTP error without leaking the API key", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ error: "quota" }, 429));
    const checker = new GoogleSafeBrowsingChecker({ apiKey: API_KEY, fetchFn });

    const error = await checker.check(["https://x.example/"]).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Safe Browsing request failed with HTTP 429");
    expect((error as Error).message).not.toContain(API_KEY);
  });

  it("does not call the API for an empty list", async () => {
    const fetchFn = vi.fn();
    const checker = new GoogleSafeBrowsingChecker({ apiKey: API_KEY, fetchFn });
    expect(await checker.check([])).toEqual(new Map());
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
