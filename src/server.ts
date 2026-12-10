import type { Server } from "node:http";
import { once } from "node:events";
import { serverConfig } from "./config/index.js";
import logger from "./config/logger.config.js";
import { connectDB, disconnectDB, pingDB } from "./config/db.config.js";
import {
  acquireLock,
  closeRedis,
  createBlockingRedisConnection,
  createRedisRateLimitStore,
  initRedis,
  pingRedis,
  redisClient,
  redisVerdictCache,
} from "./config/redis.js";
import { createApp } from "./app.js";
import { UrlService } from "./services/url.service.js";
import { LinkService } from "./services/link.service.js";
import { UrlRepository } from "./repositories/url.repository.js";
import { AccountRepository } from "./repositories/account.repository.js";
import { RedisDailyQuota } from "./repositories/quota.repository.js";
import { AccountService } from "./services/account.service.js";
import { AnalyticsService, ClickTracker } from "./services/analytics.service.js";
import { RedisClickStream } from "./repositories/click-stream.repository.js";
import { ClickRepository } from "./repositories/click.repository.js";
import { createClickWorker } from "./jobs/click-worker.js";
import { hostname } from "node:os";
import { setClickBacklogProbe } from "./observability/metrics.js";
import { shutdownTracing } from "./observability/tracing-handle.js";
import { CLICK_STREAM_KEY } from "./repositories/click-stream.repository.js";
import { CacheRepository } from "./repositories/cache.repository.js";
import { RedisIdCounter } from "./repositories/counter.repository.js";
import { ShortCodeCodec } from "./shortcode/code-permutation.js";
import { BlockIdAllocator } from "./shortcode/id-allocator.js";
import { ModerationRepository } from "./repositories/moderation.repository.js";
import { UrlSafetyService } from "./services/safety.service.js";
import { ModerationService } from "./services/moderation.service.js";
import { GoogleSafeBrowsingChecker } from "./safety/safe-browsing.js";
import { startRescanJob } from "./jobs/rescan.job.js";
import {
  createGracefulShutdown,
  type Closeable,
  type GracefulShutdown,
} from "./utils/graceful-shutdown.js";

/**
 * Composition root: the only place that creates real dependencies.
 *
 * Startup order: validated config (on import) -> MongoDB -> Redis -> listen.
 * If any step fails the process exits with code 1, so an orchestrator
 * restarts it instead of routing traffic to a broken instance.
 */

/** Closed in order on shutdown: background jobs first, then connections. */
const resources: Closeable[] = [
  { name: "MongoDB", close: disconnectDB },
  { name: "Redis", close: closeRedis },
  // Last, so spans from the shutdown itself are exported too.
  { name: "Tracing", close: shutdownTracing },
];

let lifecycle: GracefulShutdown | undefined;

async function main(): Promise<void> {
  await connectDB();
  await initRedis();

  const cache = new CacheRepository();
  const moderationRepository = new ModerationRepository();
  const threatChecker = serverConfig.SAFE_BROWSING_API_KEY
    ? new GoogleSafeBrowsingChecker({
        apiKey: serverConfig.SAFE_BROWSING_API_KEY,
        cache: redisVerdictCache,
      })
    : null;
  if (!threatChecker) {
    logger.warn("SAFE_BROWSING_API_KEY not set: reputation checks and re-scans are disabled");
  }

  const urlRepository = new UrlRepository();
  const safety = new UrlSafetyService(moderationRepository, threatChecker);
  const urlService = new UrlService({
    store: urlRepository,
    cache,
    safety,
    ids: new BlockIdAllocator(new RedisIdCounter(), serverConfig.ID_BLOCK_SIZE),
    codes: new ShortCodeCodec(serverConfig.SHORT_CODE_SECRET),
    quota: new RedisDailyQuota(),
  });
  const accounts = new AccountService(new AccountRepository());

  // Analytics: redirects append to a Redis Stream; workers move events to MongoDB.
  const clickRepository = new ClickRepository();
  const reader = serverConfig.CLICK_WORKER_ENABLED
    ? await createBlockingRedisConnection()
    : undefined;
  const clickStream = new RedisClickStream({
    maxLength: serverConfig.CLICK_STREAM_MAX_LENGTH,
    consumer: `${hostname()}-${process.pid}`,
    reader,
  });
  setClickBacklogProbe(() => redisClient.xLen(CLICK_STREAM_KEY));
  const clicks = new ClickTracker(clickStream, urlRepository, serverConfig.IP_HASH_SECRET);
  const analytics = new AnalyticsService(urlRepository, clickRepository);
  if (reader) {
    await clickStream.ensureGroup();
    const worker = createClickWorker({
      source: clickStream,
      sink: clickRepository,
      batchSize: serverConfig.CLICK_BATCH_SIZE,
    });
    worker.start();
    // Stops after the current batch (a blocked read returns within 2 s), then frees its connection.
    resources.unshift({
      name: "Click worker",
      close: async () => {
        await worker.stop();
        await reader.close();
      },
    });
  }
  // If Redis lost the counter, move it past every stored id before serving.
  const maxSeq = await urlService.recoverIdCounter();
  logger.info("Short code counter checked", { maxSeq });
  const links = new LinkService(urlRepository, cache, safety);
  const moderation = new ModerationService(moderationRepository, cache, threatChecker, {
    reportsToFlag: serverConfig.REPORTS_TO_FLAG,
    ipHashSecret: serverConfig.IP_HASH_SECRET,
  });

  if (threatChecker && serverConfig.RESCAN_INTERVAL_MS > 0) {
    const job = startRescanJob({
      moderation,
      intervalMs: serverConfig.RESCAN_INTERVAL_MS,
      acquireLock,
    });
    resources.unshift({ name: "Re-scan job", close: job.stop });
  }

  const app = createApp({
    urlService,
    links,
    moderation,
    accounts,
    analytics,
    clicks,
    geoCountryHeader: serverConfig.GEO_COUNTRY_HEADER,
    adminToken: serverConfig.ADMIN_API_TOKEN,
    anonymousLinks: serverConfig.ANONYMOUS_LINKS,
    dailyLinkQuota: serverConfig.DAILY_LINK_QUOTA,
    health: {
      checks: { mongodb: pingDB },
      optionalChecks: { redis: pingRedis },
      isShuttingDown: () => lifecycle?.isShuttingDown() ?? false,
    },
    security: {
      trustProxy: serverConfig.TRUST_PROXY,
      corsOrigins: serverConfig.CORS_ORIGINS,
      rateLimits: {
        createPerMinute: serverConfig.RATE_LIMIT_CREATE_PER_MINUTE,
        apiPerMinute: serverConfig.RATE_LIMIT_API_PER_MINUTE,
        redirectPerMinute: serverConfig.RATE_LIMIT_REDIRECT_PER_MINUTE,
        userCreatePerMinute: serverConfig.RATE_LIMIT_USER_CREATE_PER_MINUTE,
        userApiPerMinute: serverConfig.RATE_LIMIT_USER_API_PER_MINUTE,
      },
      rateLimitStore: createRedisRateLimitStore,
    },
    // Metrics expose traffic and internals: in production only with a token.
    metrics: {
      enabled: serverConfig.NODE_ENV !== "production" || serverConfig.METRICS_TOKEN !== undefined,
      token: serverConfig.METRICS_TOKEN,
    },
    apiDocs: serverConfig.API_DOCS_ENABLED ? { baseUrl: serverConfig.BASE_URL } : undefined,
  });

  const server: Server = app.listen(serverConfig.PORT);
  await once(server, "listening");

  // Idle keep-alive sockets must outlive the load balancer's idle timeout
  // (60s on AWS ALB), or the LB may reuse a socket we just closed -> 502s.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  lifecycle = createGracefulShutdown({
    server,
    resources,
    timeoutMs: serverConfig.SHUTDOWN_TIMEOUT_MS,
    delayMs: serverConfig.SHUTDOWN_DELAY_MS,
  });

  logger.info(`Server listening on port ${serverConfig.PORT}`, {
    env: serverConfig.NODE_ENV,
    baseUrl: serverConfig.BASE_URL,
  });
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => void lifecycle?.shutdown(signal));
}

// After an unexpected error the process state is unknown: log it, drain, exit non-zero.
process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled promise rejection", { reason: String(reason) });
  void lifecycle?.shutdown("unhandledRejection", 1);
});
process.on("uncaughtException", (error) => {
  logger.error("Uncaught exception", { message: error.message, stack: error.stack });
  if (lifecycle) void lifecycle.shutdown("uncaughtException", 1);
  else process.exit(1);
});

main().catch(async (error: unknown) => {
  logger.error("Startup failed", {
    message: error instanceof Error ? error.message : String(error),
  });
  // Release whatever did connect so the process can exit cleanly.
  await Promise.allSettled(resources.map((resource) => resource.close()));
  process.exit(1);
});
