import type { Server } from "node:http";
import { once } from "node:events";
import { serverConfig } from "./config/index.js";
import logger from "./config/logger.config.js";
import { connectDB, disconnectDB, pingDB } from "./config/db.config.js";
import { closeRedis, createRedisRateLimitStore, initRedis, pingRedis } from "./config/redis.js";
import { createApp } from "./app.js";
import { UrlService } from "./services/url.service.js";
import { UrlRepository } from "./repositories/url.repository.js";
import { CacheRepository } from "./repositories/cache.repository.js";
import { createGracefulShutdown, type GracefulShutdown } from "./utils/graceful-shutdown.js";

/**
 * Composition root: the only place that creates real dependencies.
 *
 * Startup order: validated config (on import) -> MongoDB -> Redis -> listen.
 * If any step fails the process exits with code 1, so an orchestrator
 * restarts it instead of routing traffic to a broken instance.
 */

const resources = [
  { name: "MongoDB", close: disconnectDB },
  { name: "Redis", close: closeRedis },
];

let lifecycle: GracefulShutdown | undefined;

async function main(): Promise<void> {
  await connectDB();
  await initRedis();

  const urlService = new UrlService(new UrlRepository(), new CacheRepository());
  const app = createApp({
    urlService,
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
      },
      rateLimitStore: createRedisRateLimitStore,
    },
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
