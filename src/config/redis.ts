import { createClient } from "redis";
import type { Store } from "express-rate-limit";
import { RedisStore, type RedisReply } from "rate-limit-redis";
import logger from "./logger.config.js";
import { serverConfig } from "./index.js";

/** Give up on the *initial* connection after this many retries (fail fast at startup). */
const STARTUP_MAX_RETRIES = 5;
const MAX_BACKOFF_MS = 5_000;

let hasConnected = false;

export const redisClient = createClient({
  username: serverConfig.REDIS_USERNAME,
  password: serverConfig.REDIS_PASSWORD,
  // While Redis is down, reject commands immediately instead of queueing
  // them in memory, so callers can fall back (e.g. redirects read MongoDB).
  disableOfflineQueue: true,
  socket: {
    host: serverConfig.REDIS_HOST,
    port: serverConfig.REDIS_PORT,
    connectTimeout: 5_000,
    reconnectStrategy: (retries, cause) => {
      if (!hasConnected && retries >= STARTUP_MAX_RETRIES) {
        // Dual-stack connect failures are AggregateErrors with an empty message.
        const reason = cause.message || (cause as NodeJS.ErrnoException).code || cause.name;
        return new Error(`Could not connect to Redis: ${reason}`);
      }
      // Exponential backoff with jitter, capped; keeps reconnecting forever after startup.
      const backoff = Math.min(100 * 2 ** retries, MAX_BACKOFF_MS);
      return backoff + Math.floor(Math.random() * 100);
    },
  },
});

redisClient.on("error", (error: Error) => logger.error("Redis error", { message: error.message }));
redisClient.on("reconnecting", () => logger.warn("Redis reconnecting"));
redisClient.on("ready", () => {
  hasConnected = true;
  logger.info("Redis ready");
});

/** Connects to Redis. Throws if it can't connect, so startup fails fast. */
export async function initRedis(): Promise<void> {
  await redisClient.connect();
}

export async function closeRedis(): Promise<void> {
  if (!redisClient.isOpen) return;
  await redisClient.close();
  logger.info("Disconnected from Redis");
}

/**
 * A second connection for commands that block (XREADGROUP BLOCK). A blocked
 * command holds its connection until it returns, which would stall every
 * other Redis call on the shared client.
 */
export async function createBlockingRedisConnection(): Promise<typeof redisClient> {
  const connection = redisClient.duplicate();
  connection.on("error", (error: Error) =>
    logger.error("Redis (blocking connection) error", { message: error.message }),
  );
  await connection.connect();
  return connection;
}

/** Readiness probe. Fails immediately while disconnected (offline queue is disabled). */
export async function pingRedis(): Promise<void> {
  await redisClient.ping();
}

/**
 * Rate-limit counters in Redis, shared by every app instance (an in-memory
 * store would give each instance its own budget). Create after initRedis():
 * the store loads its Lua script on construction.
 */
export const createRedisRateLimitStore = (prefix: string): Store =>
  new RedisStore({
    prefix,
    sendCommand: (...args: string[]) => redisClient.sendCommand(args) as Promise<RedisReply>,
  });

/**
 * Distributed lock: true for exactly one caller until the TTL expires.
 * Used so a periodic job runs on one instance, not on every replica.
 */
export async function acquireLock(key: string, ttlMs: number): Promise<boolean> {
  const result = await redisClient.set(key, String(process.pid), {
    condition: "NX",
    expiration: { type: "PX", value: ttlMs },
  });
  return result === "OK";
}

/** Short-lived Redis cache for reputation verdicts. */
export const redisVerdictCache = {
  get: (key: string) => redisClient.get(key),
  set: async (key: string, value: string, ttlSeconds: number) => {
    await redisClient.set(key, value, { expiration: { type: "EX", value: ttlSeconds } });
  },
};
