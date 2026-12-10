import logger from "../config/logger.config.js";
import type { ModerationService } from "../services/moderation.service.js";

export interface RescanJobOptions {
  moderation: Pick<ModerationService, "rescan">;
  intervalMs: number;
  /** Returns true for exactly one instance per interval (Redis SET NX PX in production). */
  acquireLock: (key: string, ttlMs: number) => Promise<boolean>;
}

export interface RescanJob {
  /** Runs one tick now (used by tests; the timer calls the same function). */
  tick: () => Promise<void>;
  /** Stops the timer and waits for a running tick, for graceful shutdown. */
  stop: () => Promise<void>;
}

const LOCK_KEY = "lock:rescan";

/**
 * Periodically re-checks links against Safe Browsing.
 *
 * Every replica runs the timer, but each tick first takes a Redis lock that
 * lives for (almost) the whole interval, so only one instance scans per
 * interval. If that instance dies, the lock simply expires and another
 * instance takes over next tick: no leader election needed.
 */
export function startRescanJob({
  moderation,
  intervalMs,
  acquireLock,
}: RescanJobOptions): RescanJob {
  let running: Promise<void> | undefined;

  const tick = async () => {
    if (running) return; // previous tick still in progress on this instance
    running = (async () => {
      try {
        const lockTtl = Math.max(intervalMs - 1_000, 1_000);
        if (!(await acquireLock(LOCK_KEY, lockTtl))) return;
        const result = await moderation.rescan();
        if (result.scanned > 0) logger.info("Re-scan finished", result);
      } catch (error) {
        logger.error("Re-scan failed", {
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        running = undefined;
      }
    })();
    await running;
  };

  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref(); // never keep the process alive just for this

  return {
    tick,
    stop: async () => {
      clearInterval(timer);
      await running;
    },
  };
}
