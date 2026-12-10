import { serverConfig } from "../config/index.js";
import logger from "../config/logger.config.js";
import { toBase62 } from "../utils/base62.js";
import {
  LinkBlockedError,
  NotFoundError,
  ServiceUnavailableError,
  UnsafeUrlError,
} from "../utils/errors/app.error.js";
import { RESERVED_SHORT_CODES } from "../validators/url.validator.js";
import type { LinkStatus, SafetyVerdict } from "./safety.service.js";

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface UrlRecord {
  id: string;
  originalUrl: string;
  shortUrl: string;
  clicks: number;
  status: LinkStatus;
  statusReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

/** What a redirect needs to know about a link. Also the cached shape. */
export interface ResolvedUrl {
  originalUrl: string;
  shortUrl: string;
  status: LinkStatus;
  statusReason?: string;
}

export interface NewUrl {
  originalUrl: string;
  shortUrl: string;
  domain: string;
  status: LinkStatus;
  statusReason?: string;
  /** Set when a reputation check ran at creation; unset links are re-scanned first. */
  lastScannedAt?: Date;
}

/**
 * What the service needs from persistent storage. Depending on this
 * interface (not on Mongoose) lets tests swap in an in-memory store.
 */
export interface UrlStore {
  create(data: NewUrl): Promise<UrlRecord>;
  findByShortUrl(shortUrl: string): Promise<ResolvedUrl | null>;
  incrementClicks(shortUrl: string): Promise<void>;
}

/** What the service needs from the cache / ID allocator (Redis in production). */
export interface UrlCache {
  getNextId(): Promise<number>;
  getUrlMapping(shortUrl: string): Promise<ResolvedUrl | null>;
  setUrlMapping(link: ResolvedUrl): Promise<void>;
  deleteUrlMapping(shortUrl: string): Promise<void>;
}

/** Decides whether a destination is safe to shorten (UrlSafetyService in production). */
export interface DestinationChecker {
  assess(url: string): Promise<SafetyVerdict>;
}

export class UrlService {
  constructor(
    private readonly urlStore: UrlStore,
    private readonly urlCache: UrlCache,
    private readonly safety: DestinationChecker,
    private readonly baseUrl: string = serverConfig.BASE_URL,
  ) {}

  /**
   * @throws UnsafeUrlError when the destination fails a safety check.
   * Suspicious-but-allowed destinations are created as "flagged" and the
   * reasons are returned as warnings.
   */
  async createShortUrl(originalUrl: string) {
    const verdict = await this.safety.assess(originalUrl);
    if (verdict.status === "blocked") {
      logger.warn("Rejected unsafe destination", {
        domain: verdict.domain,
        reasons: verdict.reasons,
      });
      throw new UnsafeUrlError(verdict.reasons);
    }

    const shortUrl = await this.allocateShortCode();
    const statusReason = verdict.reasons.length > 0 ? verdict.reasons.join("; ") : undefined;
    const url = await this.urlStore.create({
      originalUrl,
      shortUrl,
      domain: verdict.domain,
      status: verdict.status,
      statusReason,
      lastScannedAt: verdict.scanned ? new Date() : undefined,
    });
    await this.warmCache({ originalUrl, shortUrl, status: verdict.status, statusReason });

    return {
      id: url.id,
      shortUrl,
      originalUrl,
      fullUrl: `${this.baseUrl}/${shortUrl}`,
      status: verdict.status,
      warnings: verdict.status === "flagged" ? verdict.reasons : [],
      createdAt: url.createdAt,
      updatedAt: url.updatedAt,
    };
  }

  /**
   * Resolves a short code (cache-aside). Pure read: it does NOT count a
   * click, so API lookups don't inflate analytics. Flagged links are
   * returned with their status so the caller can warn the user.
   *
   * @throws NotFoundError when the code does not exist.
   * @throws LinkBlockedError when the link was disabled; the destination is never revealed.
   */
  async getOriginalUrl(shortUrl: string): Promise<ResolvedUrl> {
    const link = await this.resolve(shortUrl);
    if (link.status === "blocked") {
      throw new LinkBlockedError();
    }
    return link;
  }

  /** Counts exactly one click for a redirect. */
  async recordClick(shortUrl: string): Promise<void> {
    await this.urlStore.incrementClicks(shortUrl);
  }

  private async resolve(shortUrl: string): Promise<ResolvedUrl> {
    const cached = await this.readCache(shortUrl);
    if (cached) return cached;

    const link = await this.urlStore.findByShortUrl(shortUrl);
    if (!link) {
      throw new NotFoundError("Short URL not found");
    }

    await this.warmCache(link);
    return link;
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
  private async readCache(shortUrl: string): Promise<ResolvedUrl | null> {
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
  private async warmCache(link: ResolvedUrl): Promise<void> {
    try {
      await this.urlCache.setUrlMapping(link);
    } catch (error) {
      logger.warn("Cache write failed", { shortUrl: link.shortUrl, message: errorMessage(error) });
    }
  }
}
