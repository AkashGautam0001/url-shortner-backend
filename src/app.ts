import express, { type Express } from "express";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import v1Router from "./routers/v1/index.router.js";
import { appErrorHandler, genericErrorHandler } from "./middlewares/error.middleware.js";
import { attachCorrelationIdMiddleware } from "./middlewares/correlation.middleware.js";
import { createTrpcRouter } from "./routers/trpc/index.js";
import { createRedirectHandler } from "./controllers/url.controller.js";
import { createHealthRouter, type HealthDependencies } from "./controllers/health.controller.js";
import type { UrlService } from "./services/url.service.js";

export interface AppDependencies {
  urlService: UrlService;
  health: HealthDependencies;
}

/**
 * Builds the Express app without starting it or opening any connection.
 * server.ts wires real dependencies; tests pass in-memory ones and drive
 * the app with Supertest.
 */
export function createApp({ urlService, health }: AppDependencies): Express {
  const app = express();

  // Probes go first: no body parsing or correlation IDs needed.
  app.use(createHealthRouter(health));

  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(attachCorrelationIdMiddleware);

  app.use("/trpc", createExpressMiddleware({ router: createTrpcRouter({ urlService }) }));
  app.use("/api/v1", v1Router);

  // Must stay LAST: it matches any single-segment path.
  app.get("/:shortUrl", createRedirectHandler(urlService));

  app.use(appErrorHandler);
  app.use(genericErrorHandler);

  return app;
}
