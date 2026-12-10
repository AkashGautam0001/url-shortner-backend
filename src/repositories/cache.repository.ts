import { redisClient } from "../config/redis.js";
import type { LinkStatus } from "../services/safety.service.js";
import { CACHED_NOT_FOUND, type ResolvedUrl, type UrlCache } from "../services/url.service.js";

/** Hot links stay cached for a day; misses fall back to MongoDB. */
const URL_CACHE_TTL_SECONDS = 60 * 60 * 24;

/**
 * Unknown codes are remembered for a minute. Short on purpose: a code that
 * doesn't exist now may be created later (creating a link overwrites this
 * entry anyway). Long enough to absorb scanners and repeated typos.
 */
const NOT_FOUND_TTL_SECONDS = 60;

/** Not JSON and not a URL, so it can't be mistaken for a cached link. */
const NOT_FOUND_MARKER = "-";

const urlKey = (shortUrl: string) => `url:${shortUrl}`;

interface CachedLink {
  u: string;
  s: LinkStatus;
  r?: string;
  /** expiresAt as epoch ms */
  e?: number;
  /** 1 when disabled */
  d?: 1;
}

/**
 * Redis access. The connection is opened once at startup (server.ts);
 * while Redis is down every call rejects immediately, and the service
 * decides how to degrade.
 *
 * Values are compact JSON ({ u, s, r, e, d }) so a redirect has everything it
 * needs without touching MongoDB. Entries written before statuses existed
 * are plain URL strings and are read as active links.
 */
export class CacheRepository implements UrlCache {
  async setUrlMapping(link: ResolvedUrl): Promise<void> {
    const value: CachedLink = { u: link.originalUrl, s: link.status, r: link.statusReason };
    if (link.expiresAt) value.e = link.expiresAt.getTime();
    if (link.disabled) value.d = 1;
    await redisClient.set(urlKey(link.shortUrl), JSON.stringify(value), {
      expiration: { type: "EX", value: URL_CACHE_TTL_SECONDS },
    });
  }

  async setNotFound(shortUrl: string): Promise<void> {
    await redisClient.set(urlKey(shortUrl), NOT_FOUND_MARKER, {
      expiration: { type: "EX", value: NOT_FOUND_TTL_SECONDS },
    });
  }

  async getUrlMapping(shortUrl: string): Promise<ResolvedUrl | typeof CACHED_NOT_FOUND | null> {
    const raw = await redisClient.get(urlKey(shortUrl));
    if (raw === null) return null;
    if (raw === NOT_FOUND_MARKER) return CACHED_NOT_FOUND;
    if (!raw.startsWith("{")) {
      return { originalUrl: raw, shortUrl, status: "active" };
    }
    const cached = JSON.parse(raw) as CachedLink;
    const link: ResolvedUrl = { originalUrl: cached.u, shortUrl, status: cached.s };
    if (cached.r) link.statusReason = cached.r;
    if (cached.e) link.expiresAt = new Date(cached.e);
    if (cached.d) link.disabled = true;
    return link;
  }

  async deleteUrlMapping(shortUrl: string): Promise<void> {
    await redisClient.del(urlKey(shortUrl));
  }
}
