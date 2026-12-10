import { serverConfig } from "../config/index.js";
import logger from "../config/logger.config.js";
import { toBase62 } from "../utils/base62.js";
import { NotFoundError, ServiceUnavailableError } from "../utils/errors/app.error.js";
import { RESERVED_SHORT_CODES } from "../validators/url.validator.js";

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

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
    const shortUrl = await this.allocateShortCode();
    const url = await this.urlStore.create({ originalUrl, shortUrl });
    await this.warmCache(shortUrl, originalUrl);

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
    const cached = await this.readCache(shortUrl);
    if (cached) {
      return { originalUrl: cached, shortUrl };
    }

    const url = await this.urlStore.findByShortUrl(shortUrl);
    if (!url) {
      throw new NotFoundError("Short URL not found");
    }

    await this.warmCache(shortUrl, url.originalUrl);
    return { originalUrl: url.originalUrl, shortUrl: url.shortUrl };
  }

  /** Counts exactly one click for a redirect. */
  async recordClick(shortUrl: string): Promise<void> {
    await this.urlStore.incrementClicks(shortUrl);
  }

  /**
   * Next unused code from the counter, skipping reserved route names.
   * The counter is the one hard Redis dependency: without it we can't
   * guarantee unique codes, so creation fails with a retryable 503.
   */
  private async allocateShortCode(): Promise<string> {
    for (;;) {
      let id: number;
      try {
        id = await this.urlCache.getNextId();
      } catch (error) {
        logger.error("Short code allocation failed", { message: errorMessage(error) });
        throw new ServiceUnavailableError("Link creation is temporarily unavailable");
      }
      const code = toBase62(id);
      if (!RESERVED_SHORT_CODES.has(code)) return code;
    }
  }

  /** Cache reads are best-effort: if Redis is down, fall through to MongoDB. */
  private async readCache(shortUrl: string): Promise<string | null> {
    try {
      return await this.urlCache.getUrlMapping(shortUrl);
    } catch (error) {
      logger.warn("Cache read failed, falling back to database", {
        shortUrl,
        message: errorMessage(error),
      });
      return null;
    }
  }

  /** Cache writes are best-effort: MongoDB is the source of truth. */
  private async warmCache(shortUrl: string, originalUrl: string): Promise<void> {
    try {
      await this.urlCache.setUrlMapping(shortUrl, originalUrl);
    } catch (error) {
      logger.warn("Cache write failed", { shortUrl, message: errorMessage(error) });
    }
  }
}
