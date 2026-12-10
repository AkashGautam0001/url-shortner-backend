import { serverConfig } from "../config/index.js";
import { redisClient } from "../config/redis.js";
import type { LinkStatus } from "../services/safety.service.js";
import type { ResolvedUrl, UrlCache } from "../services/url.service.js";

/** Hot links stay cached for a day; misses fall back to MongoDB. */
const URL_CACHE_TTL_SECONDS = 60 * 60 * 24;

const urlKey = (shortUrl: string) => `url:${shortUrl}`;

interface CachedLink {
  u: string;
  s: LinkStatus;
  r?: string;
}

/**
 * Redis access. The connection is opened once at startup (server.ts);
 * while Redis is down every call rejects immediately, and the service
 * decides how to degrade.
 *
 * Values are compact JSON ({ u, s, r }) so a redirect knows the link status
 * without touching MongoDB. Entries written before statuses existed are
 * plain URL strings and are read as active links.
 */
export class CacheRepository implements UrlCache {
  async getNextId(): Promise<number> {
    return redisClient.incr(serverConfig.REDIS_COUNTER_KEY);
  }

  async setUrlMapping(link: ResolvedUrl): Promise<void> {
    const value: CachedLink = { u: link.originalUrl, s: link.status, r: link.statusReason };
    await redisClient.set(urlKey(link.shortUrl), JSON.stringify(value), {
      expiration: { type: "EX", value: URL_CACHE_TTL_SECONDS },
    });
  }

  async getUrlMapping(shortUrl: string): Promise<ResolvedUrl | null> {
    const raw = await redisClient.get(urlKey(shortUrl));
    if (raw === null) return null;
    if (!raw.startsWith("{")) {
      return { originalUrl: raw, shortUrl, status: "active" };
    }
    const cached = JSON.parse(raw) as CachedLink;
    return { originalUrl: cached.u, shortUrl, status: cached.s, statusReason: cached.r };
  }

  async deleteUrlMapping(shortUrl: string): Promise<void> {
    await redisClient.del(urlKey(shortUrl));
  }
}
