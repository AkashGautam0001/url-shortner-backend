import { serverConfig } from "../config/index.js";
import { CacheRepository } from "../repositories/cache.repository.js";
import { UrlRepository } from "../repositories/url.repository.js";
import { toBase62 } from "../utils/base62.js";
import { NotFoundError } from "../utils/errors/app.error.js";

export interface ResolvedUrl {
  originalUrl: string;
  shortUrl: string;
}

export class UrlService {
  constructor(
    private readonly urlRepository: UrlRepository,
    private readonly cacheRepository: CacheRepository,
  ) {}

  async createShortUrl(originalUrl: string) {
    const nextId = await this.cacheRepository.getNextId();
    const shortUrl = toBase62(nextId);
    const url = await this.urlRepository.create({ originalUrl, shortUrl });
    await this.cacheRepository.setUrlMapping(shortUrl, originalUrl);

    return {
      id: url._id.toString(),
      shortUrl,
      originalUrl,
      fullUrl: `${serverConfig.BASE_URL}/${shortUrl}`,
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
    const cached = await this.cacheRepository.getUrlMapping(shortUrl);
    if (cached) {
      return { originalUrl: cached, shortUrl };
    }

    const url = await this.urlRepository.findByShortUrl(shortUrl);
    if (!url) {
      throw new NotFoundError("Short URL not found");
    }

    await this.cacheRepository.setUrlMapping(shortUrl, url.originalUrl);
    return { originalUrl: url.originalUrl, shortUrl: url.shortUrl };
  }

  /** Counts exactly one click for a redirect. */
  async recordClick(shortUrl: string): Promise<void> {
    await this.urlRepository.incrementClicks(shortUrl);
  }
}
