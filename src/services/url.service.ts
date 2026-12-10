import { serverConfig } from "../config/index.js";
import logger from "../config/logger.config.js";
import type { ShortCodeEncoder } from "../shortcode/code-permutation.js";
import type { IdAllocator } from "../shortcode/id-allocator.js";
import {
  AliasTakenError,
  LinkBlockedError,
  NotFoundError,
  ServiceUnavailableError,
  UnsafeUrlError,
} from "../utils/errors/app.error.js";
import { RESERVED_SHORT_CODES } from "../validators/url.validator.js";
import type { LinkStatus, SafetyVerdict } from "./safety.service.js";

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Generated-code attempts before giving up with a retryable 503. */
const MAX_CODE_ATTEMPTS = 5;

/** Thrown by a UrlStore when the short code already exists (unique index). */
export class DuplicateShortCodeError extends Error {
  constructor(public readonly shortUrl: string) {
    super(`Short code "${shortUrl}" already exists`);
    this.name = "DuplicateShortCodeError";
  }
}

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
  /** Counter id behind a generated code (absent for aliases); used to recover the counter. */
  seq?: number;
}

/**
 * What the service needs from persistent storage. Depending on this
 * interface (not on Mongoose) lets tests swap in an in-memory store.
 */
export interface UrlStore {
  /** @throws DuplicateShortCodeError when the code is taken. */
  create(data: NewUrl): Promise<UrlRecord>;
  findByShortUrl(shortUrl: string): Promise<ResolvedUrl | null>;
  incrementClicks(shortUrl: string): Promise<void>;
  /** Highest counter id stored so far (0 if none). */
  findMaxSeq(): Promise<number>;
}

/** What the service needs from the cache (Redis in production). */
export interface UrlCache {
  getUrlMapping(shortUrl: string): Promise<ResolvedUrl | null>;
  setUrlMapping(link: ResolvedUrl): Promise<void>;
  deleteUrlMapping(shortUrl: string): Promise<void>;
}

/** Decides whether a destination is safe to shorten (UrlSafetyService in production). */
export interface DestinationChecker {
  assess(url: string): Promise<SafetyVerdict>;
}

export interface UrlServiceDeps {
  store: UrlStore;
  cache: UrlCache;
  safety: DestinationChecker;
  ids: IdAllocator;
  codes: ShortCodeEncoder;
  baseUrl?: string;
}

export class UrlService {
  private readonly urlStore: UrlStore;
  private readonly urlCache: UrlCache;
  private readonly safety: DestinationChecker;
  private readonly ids: IdAllocator;
  private readonly codes: ShortCodeEncoder;
  private readonly baseUrl: string;

  constructor(deps: UrlServiceDeps) {
    this.urlStore = deps.store;
    this.urlCache = deps.cache;
    this.safety = deps.safety;
    this.ids = deps.ids;
    this.codes = deps.codes;
    this.baseUrl = deps.baseUrl ?? serverConfig.BASE_URL;
  }

  /**
   * @param alias optional custom code (already format-validated); otherwise one is generated.
   * @throws UnsafeUrlError when the destination fails a safety check.
   * @throws AliasTakenError (409) when the alias is in use.
   * Suspicious-but-allowed destinations are created as "flagged" and the
   * reasons are returned as warnings.
   */
  async createShortUrl(originalUrl: string, alias?: string) {
    const verdict = await this.safety.assess(originalUrl);
    if (verdict.status === "blocked") {
      logger.warn("Rejected unsafe destination", {
        domain: verdict.domain,
        reasons: verdict.reasons,
      });
      throw new UnsafeUrlError(verdict.reasons);
    }

    const statusReason = verdict.reasons.length > 0 ? verdict.reasons.join("; ") : undefined;
    const fields = {
      originalUrl,
      domain: verdict.domain,
      status: verdict.status,
      statusReason,
      lastScannedAt: verdict.scanned ? new Date() : undefined,
    };
    const url = alias
      ? await this.insertWithAlias(fields, alias)
      : await this.insertWithGeneratedCode(fields);
    const shortUrl = url.shortUrl;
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
   * Makes sure the shared counter is past every id already stored. Run at
   * startup and after a collision: if Redis lost the counter (flush,
   * failover without persistence) it would otherwise restart at 1 and
   * re-issue codes that exist.
   */
  async recoverIdCounter(): Promise<number> {
    const maxSeq = await this.urlStore.findMaxSeq();
    await this.ids.resync(maxSeq);
    return maxSeq;
  }

  /** Custom alias: taken or reserved -> 409. Doesn't use a counter id. */
  private async insertWithAlias(fields: Omit<NewUrl, "shortUrl">, alias: string) {
    if (RESERVED_SHORT_CODES.has(alias.toLowerCase())) {
      throw new AliasTakenError();
    }
    try {
      return await this.urlStore.create({ ...fields, shortUrl: alias });
    } catch (error) {
      // The unique index decides races between two requests for the same alias.
      if (error instanceof DuplicateShortCodeError) throw new AliasTakenError();
      throw error;
    }
  }

  /**
   * Generated code: next id -> keyed shuffle -> insert. A collision means the
   * counter went backwards or an alias took that code; either way, resync
   * the counter and try the next id.
   */
  private async insertWithGeneratedCode(fields: Omit<NewUrl, "shortUrl">) {
    for (let attempt = 1; attempt <= MAX_CODE_ATTEMPTS; attempt++) {
      const seq = await this.allocateId();
      const shortUrl = this.codes.encode(seq);
      if (RESERVED_SHORT_CODES.has(shortUrl.toLowerCase())) continue;

      try {
        return await this.urlStore.create({ ...fields, shortUrl, seq });
      } catch (error) {
        if (!(error instanceof DuplicateShortCodeError)) throw error;
        logger.warn("Generated short code already exists, resyncing the counter", {
          shortUrl,
          seq,
          attempt,
        });
        await this.recoverIdCounter().catch((recoveryError: unknown) => {
          logger.error("Counter resync failed", { message: errorMessage(recoveryError) });
        });
      }
    }
    logger.error("Could not find a free short code", { attempts: MAX_CODE_ATTEMPTS });
    throw new ServiceUnavailableError("Link creation is temporarily unavailable");
  }

  /**
   * The counter is the one hard Redis dependency for creation: without it we
   * can't guarantee unique codes, so creation fails with a retryable 503
   * (once this instance's reserved block of ids is used up).
   */
  private async allocateId(): Promise<number> {
    try {
      return await this.ids.nextId();
    } catch (error) {
      logger.error("Short code allocation failed", { message: errorMessage(error) });
      throw new ServiceUnavailableError("Link creation is temporarily unavailable");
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
