import { serverConfig } from "../config/index.js";
import { redisClient } from "../config/redis.js";
import type { IdCounter } from "../shortcode/id-allocator.js";

/**
 * Raises the counter to ARGV[1] only if it is lower. Runs atomically inside
 * Redis, so a concurrent INCRBY can't be lost or overwritten. ARGV[1] is
 * written back as the original string to avoid Lua number formatting.
 */
const ENSURE_AT_LEAST = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if current < tonumber(ARGV[1]) then
  redis.call('SET', KEYS[1], ARGV[1])
end
return 0
`;

export class RedisIdCounter implements IdCounter {
  constructor(private readonly key: string = serverConfig.REDIS_COUNTER_KEY) {}

  reserve(count: number): Promise<number> {
    return redisClient.incrBy(this.key, count);
  }

  async ensureAtLeast(value: number): Promise<void> {
    await redisClient.eval(ENSURE_AT_LEAST, { keys: [this.key], arguments: [String(value)] });
  }
}
