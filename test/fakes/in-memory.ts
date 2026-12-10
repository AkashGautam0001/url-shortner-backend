import type { SecurityOptions } from "../../src/app.js";
import { UrlService } from "../../src/services/url.service.js";
import type { ResolvedUrl, UrlCache, UrlRecord, UrlStore } from "../../src/services/url.service.js";

/** In-memory UrlStore: behaves like MongoDB for the operations the service uses. */
export class InMemoryUrlStore implements UrlStore {
  readonly records = new Map<string, UrlRecord>();

  async create(data: { originalUrl: string; shortUrl: string }): Promise<UrlRecord> {
    if (this.records.has(data.shortUrl)) {
      throw new Error(`E11000 duplicate key error: shortUrl "${data.shortUrl}"`);
    }
    const now = new Date();
    const record: UrlRecord = {
      id: String(this.records.size + 1),
      ...data,
      clicks: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.records.set(data.shortUrl, record);
    return { ...record };
  }

  async findByShortUrl(shortUrl: string): Promise<ResolvedUrl | null> {
    const record = this.records.get(shortUrl);
    return record ? { originalUrl: record.originalUrl, shortUrl: record.shortUrl } : null;
  }

  async incrementClicks(shortUrl: string): Promise<void> {
    const record = this.records.get(shortUrl);
    if (record) record.clicks += 1;
  }

  clicksOf(shortUrl: string): number {
    return this.records.get(shortUrl)?.clicks ?? 0;
  }
}

/** In-memory UrlCache: an INCR counter plus a key/value map. */
export class InMemoryUrlCache implements UrlCache {
  /** Last id handed out; set it to make the next id predictable. */
  counter = 0;
  readonly mappings = new Map<string, string>();

  async getNextId(): Promise<number> {
    this.counter += 1;
    return this.counter;
  }

  async getUrlMapping(shortUrl: string): Promise<string | null> {
    return this.mappings.get(shortUrl) ?? null;
  }

  async setUrlMapping(shortUrl: string, originalUrl: string): Promise<void> {
    this.mappings.set(shortUrl, originalUrl);
  }
}

export const TEST_BASE_URL = "https://sho.rt";

export function createInMemoryService() {
  const store = new InMemoryUrlStore();
  const cache = new InMemoryUrlCache();
  const service = new UrlService(store, cache, TEST_BASE_URL);
  return { store, cache, service };
}

/** Health dependencies where every check passes and no shutdown is in progress. */
export const healthyDeps = () => ({
  checks: { mongodb: async () => {} },
  optionalChecks: { redis: async () => {} },
  isShuttingDown: () => false,
});

/** Security options for tests: no proxies, no CORS, limits too high to trip by accident. */
export const testSecurity = (overrides: Partial<SecurityOptions> = {}): SecurityOptions => ({
  trustProxy: 0,
  corsOrigins: [],
  rateLimits: { createPerMinute: 1_000, apiPerMinute: 1_000, redirectPerMinute: 1_000 },
  ...overrides,
});
