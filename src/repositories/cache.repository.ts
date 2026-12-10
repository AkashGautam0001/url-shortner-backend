import { serverConfig } from "../config/index.js";
import { redisClient } from "../config/redis.js";
import type { UrlCache } from "../services/url.service.js";

/** Hot links stay cached for a day; misses fall back to MongoDB. */
const URL_CACHE_TTL_SECONDS = 60 * 60 * 24;

const urlKey = (shortUrl: string) => `url:${shortUrl}`;

/**
 * Redis access. The connection is opened once at startup (server.ts);
 * while Redis is down every call rejects immediately, and the service
 * decides how to degrade.
 */
export class CacheRepository implements UrlCache {
  async getNextId(): Promise<number> {
    return redisClient.incr(serverConfig.REDIS_COUNTER_KEY);
  }

  async setUrlMapping(shortUrl: string, originalUrl: string): Promise<void> {
    await redisClient.set(urlKey(shortUrl), originalUrl, { EX: URL_CACHE_TTL_SECONDS });
  }

  async getUrlMapping(shortUrl: string): Promise<string | null> {
    return redisClient.get(urlKey(shortUrl));
  }

  async deleteUrlMapping(shortUrl: string): Promise<void> {
    await redisClient.del(urlKey(shortUrl));
  }
}
