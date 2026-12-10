import { serverConfig } from "../config/index.js";
import { toBase62 } from "../utils/base62.js";
import { NotFoundError } from "../utils/errors/app.error.js";

export interface UrlRecord {
  id: string;
  originalUrl: string;
  shortUrl: string;
  clicks: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ResolvedUrl {
  originalUrl: string;
  shortUrl: string;
}

/**
 * What the service needs from persistent storage. Depending on this
 * interface (not on Mongoose) lets tests swap in an in-memory store.
 */
export interface UrlStore {
  create(data: { originalUrl: string; shortUrl: string }): Promise<UrlRecord>;
  findByShortUrl(shortUrl: string): Promise<ResolvedUrl | null>;
  incrementClicks(shortUrl: string): Promise<void>;
}

/** What the service needs from the cache / ID allocator (Redis in production). */
export interface UrlCache {
  getNextId(): Promise<number>;
  getUrlMapping(shortUrl: string): Promise<string | null>;
  setUrlMapping(shortUrl: string, originalUrl: string): Promise<void>;
}

export class UrlService {
  constructor(
    private readonly urlStore: UrlStore,
    private readonly urlCache: UrlCache,
    private readonly baseUrl: string = serverConfig.BASE_URL,
  ) {}

  async createShortUrl(originalUrl: string) {
    const nextId = await this.urlCache.getNextId();
    const shortUrl = toBase62(nextId);
    const url = await this.urlStore.create({ originalUrl, shortUrl });
    await this.urlCache.setUrlMapping(shortUrl, originalUrl);

    return {
      id: url.id,
      shortUrl,
      originalUrl,
      fullUrl: `${this.baseUrl}/${shortUrl}`,
      createdAt: url.createdAt,
      updatedAt: url.updatedAt,
    };
  }

  /**
   * Resolves a short code to its destination (cache-aside).
   * Pure read: it does NOT count a click, so API lookups don't
   * inflate analytics. Only the redirect path calls recordClick().
   *
   * @throws NotFoundError when the code does not exist.
   */
  async getOriginalUrl(shortUrl: string): Promise<ResolvedUrl> {
    const cached = await this.urlCache.getUrlMapping(shortUrl);
    if (cached) {
      return { originalUrl: cached, shortUrl };
    }

    const url = await this.urlStore.findByShortUrl(shortUrl);
    if (!url) {
      throw new NotFoundError("Short URL not found");
    }

    await this.urlCache.setUrlMapping(shortUrl, url.originalUrl);
    return { originalUrl: url.originalUrl, shortUrl: url.shortUrl };
  }

  /** Counts exactly one click for a redirect. */
  async recordClick(shortUrl: string): Promise<void> {
    await this.urlStore.incrementClicks(shortUrl);
  }
}
