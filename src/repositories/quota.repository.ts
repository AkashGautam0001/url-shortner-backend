import { redisClient } from "../config/redis.js";
import type { DailyQuota } from "../services/url.service.js";

/** Counters live two days, so yesterday's key is still readable around midnight. */
const TTL_SECONDS = 2 * 24 * 60 * 60;

/** One counter per user per UTC day: quota:links:<userId>:<YYYY-MM-DD>. */
const keyFor = (userId: string, now = new Date()) =>
  `quota:links:${userId}:${now.toISOString().slice(0, 10)}`;

/**
 * Daily link quota in Redis. A calendar-day window (resets at 00:00 UTC) is
 * what users expect from "links per day"; the per-minute rate limits already
 * smooth out bursts.
 */
export class RedisDailyQuota implements DailyQuota {
  async consume(userId: string): Promise<number> {
    const key = keyFor(userId);
    // INCR and EXPIRE in one transaction, so a key can't be left without a TTL.
    const [count] = await redisClient.multi().incr(key).expire(key, TTL_SECONDS, "NX").exec();
    return Number(count);
  }

  async release(userId: string): Promise<void> {
    await redisClient.decr(keyFor(userId));
  }

  async used(userId: string): Promise<number> {
    return Number((await redisClient.get(keyFor(userId))) ?? 0);
  }
}
