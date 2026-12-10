import { serverConfig } from "../config/index.js";
import { redisClient } from "../config/redis.js";
import type { UrlCache } from "../services/url.service.js";

/** Hot links stay cached for a day; misses fall back to MongoDB. */
const URL_CACHE_TTL_SECONDS = 60 * 60 * 24;

export class CacheRepository implements UrlCache {
  async getNextId(): Promise<number> {
    const key = serverConfig.REDIS_COUNTER_KEY;
    if (!redisClient.isOpen) {
      await redisClient.connect();
    }
    const result = await redisClient.incr(key);
    return result;
  }

  async setUrlMapping(shortUrl: string, originalUrl: string): Promise<void> {
    const key = `url:${shortUrl}`;
    if (!redisClient.isOpen) {
      await redisClient.connect();
    }
    await redisClient.set(key, originalUrl, { EX: URL_CACHE_TTL_SECONDS });
    return;
  }

  async getUrlMapping(shortUrl: string): Promise<string | null> {
    const key = `url:${shortUrl}`;
    if (!redisClient.isOpen) {
      await redisClient.connect();
    }
    const result = await redisClient.get(key);
    return result;
  }

  async deleteUrlMapping(shortUrl: string): Promise<void> {
    const key = `url:${shortUrl}`;
    if (!redisClient.isOpen) {
      await redisClient.connect();
    }
    await redisClient.del(key);
    return;
  }
}
