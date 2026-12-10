import { serverConfig } from "./config/index.js";
import logger from "./config/logger.config.js";
import { connectDB } from "./config/db.config.js";
import { closeRedis, initRedis } from "./config/redis.js";
import { createApp } from "./app.js";
import { UrlService } from "./services/url.service.js";
import { UrlRepository } from "./repositories/url.repository.js";
import { CacheRepository } from "./repositories/cache.repository.js";

/**
 * Composition root: the only place that creates real dependencies.
 */
const urlService = new UrlService(new UrlRepository(), new CacheRepository());
const app = createApp({ urlService });

app.listen(serverConfig.PORT, async () => {
  logger.info(`Server running at http://localhost:${serverConfig.PORT}`);
  await connectDB();
  await initRedis();
  logger.info("Press Ctrl+C to stop server");
});

process.on("SIGINT", async () => {
  logger.info("Shutting down server...");
  await closeRedis();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  logger.info("Shutting down server...");
  await closeRedis();
  process.exit(0);
});
