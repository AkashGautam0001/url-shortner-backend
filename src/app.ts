import express, { type Express } from "express";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import v1Router from "./routers/v1/index.router.js";
import {
  appErrorHandler,
  genericErrorHandler,
  httpErrorHandler,
} from "./middlewares/error.middleware.js";
import { attachCorrelationIdMiddleware } from "./middlewares/correlation.middleware.js";
import { createCors, securityHeaders } from "./middlewares/security.middleware.js";
import {
  createRateLimiters,
  type RateLimitConfig,
  type RateLimitStoreFactory,
} from "./middlewares/rate-limit.middleware.js";
import { createTrpcRouter } from "./routers/trpc/index.js";
import { createRedirectHandler } from "./controllers/url.controller.js";
import { createHealthRouter, type HealthDependencies } from "./controllers/health.controller.js";
import type { UrlService } from "./services/url.service.js";
import type { ModerationService } from "./services/moderation.service.js";
import type { LinkService } from "./services/link.service.js";
import type { AccountService } from "./services/account.service.js";
import type { AnalyticsService, ClickTracker } from "./services/analytics.service.js";
import { createContext } from "./routers/trpc/context.js";
import { createAuthMiddleware } from "./middlewares/auth.middleware.js";
import { NotFoundError } from "./utils/errors/app.error.js";
import swaggerUi from "swagger-ui-express";
import {
  createMetricsHandler,
  createRequestObserver,
} from "./middlewares/observability.middleware.js";
import { buildOpenApiDocument } from "./docs/openapi.js";

/** Largest JSON body we accept. A create request is a URL of at most 2 KB. */
const MAX_BODY_BYTES = 10 * 1024;

export interface SecurityOptions {
  /** Number of reverse proxies in front of the app (see TRUST_PROXY). */
  trustProxy: number;
  corsOrigins: readonly string[];
  rateLimits: RateLimitConfig;
  /** Shared store for rate-limit counters (Redis in production, in-memory if omitted). */
  rateLimitStore?: RateLimitStoreFactory;
}

export interface AppDependencies {
  urlService: UrlService;
  links: LinkService;
  moderation: ModerationService;
  accounts: AccountService;
  analytics: AnalyticsService;
  /** Records redirects for analytics. */
  clicks: ClickTracker;
  /** Request header carrying the visitor's country, set by a trusted CDN (GEO_COUNTRY_HEADER). */
  geoCountryHeader?: string;
  /** Bootstrap admin bearer token; when unset only admin-role users can call admin.*. */
  adminToken?: string;
  /** Whether url.create works without an API key (default true). */
  anonymousLinks?: boolean;
  /** Default per-user daily link quota (default 1000). */
  dailyLinkQuota?: number;
  health: HealthDependencies;
  security: SecurityOptions;
  /** GET /metrics for Prometheus. Omitted = enabled without a token. */
  metrics?: { enabled: boolean; token?: string };
  /** GET /openapi.json and the Swagger UI at /docs. Omitted = not served. */
  apiDocs?: { baseUrl: string };
}

/**
 * Builds the Express app without starting it or opening any connection.
 * server.ts wires real dependencies; tests pass in-memory ones and drive
 * the app with Supertest.
 *
 * Middleware order matters:
 *   trust proxy -> security headers -> probes and /metrics (no limits) ->
 *   correlation id -> request log + latency metric -> API docs -> CORS ->
 *   authentication -> rate limits (per user or per IP) -> body parsing ->
 *   routes -> 404 -> errors
 */
export function createApp({
  urlService,
  links,
  moderation,
  accounts,
  analytics,
  clicks,
  geoCountryHeader,
  adminToken,
  anonymousLinks = true,
  dailyLinkQuota = 1000,
  health,
  security,
  metrics = { enabled: true },
  apiDocs,
}: AppDependencies): Express {
  const app = express();
  const limiters = createRateLimiters(security.rateLimits, security.rateLimitStore);
  const apiCors = createCors(security.corsOrigins);
  // Runs before the limiters so they can count keyed requests per user.
  const authenticate = createAuthMiddleware({ accounts, adminToken });

  app.set("trust proxy", security.trustProxy);
  app.use(securityHeaders());

  // Probes are polled constantly by the orchestrator: never rate limited.
  app.use(createHealthRouter(health));

  // Scraped every few seconds: never rate limited, logged or timed.
  if (metrics.enabled) app.get("/metrics", createMetricsHandler(metrics.token));

  app.use(attachCorrelationIdMiddleware);
  const trpcRouter = createTrpcRouter({
    urlService,
    links,
    moderation,
    accounts,
    analytics,
    anonymousLinks,
    dailyLinkQuota,
  });
  app.use(createRequestObserver(new Set(Object.keys(trpcRouter._def.procedures))));

  if (apiDocs) {
    const document = buildOpenApiDocument(apiDocs.baseUrl);
    app.get("/openapi.json", (_req, res) => {
      res.json(document);
    });
    app.use("/docs", swaggerUi.serve, swaggerUi.setup(document));
  }

  // --- tRPC API ---
  // Batching is disabled: otherwise one HTTP request could carry hundreds of
  // url.create calls and count only once against the rate limit. tRPC parses
  // its own body (with a size cap), so express.json is not used here.
  app.use("/trpc", apiCors, authenticate, limiters.api);
  app.use("/trpc/url.create", limiters.create);
  app.use("/trpc/url.report", limiters.report);
  app.use(
    "/trpc",
    createExpressMiddleware({
      router: trpcRouter,
      createContext,
      allowBatching: false,
      maxBodySize: MAX_BODY_BYTES,
    }),
  );

  // --- REST API ---
  app.use("/api", apiCors, authenticate, limiters.api, express.json({ limit: MAX_BODY_BYTES }));
  app.use("/api/v1", v1Router);

  // --- Redirects ---
  // Must stay LAST among routes: it matches any single-segment path.
  app.get(
    "/:shortUrl",
    limiters.redirect,
    createRedirectHandler(urlService, clicks, { countryHeader: geoCountryHeader }),
  );

  // Anything else (e.g. POST /abc, GET /a/b) gets a JSON 404, not Express' HTML page.
  app.use(() => {
    throw new NotFoundError("Route not found");
  });

  app.use(httpErrorHandler);
  app.use(appErrorHandler);
  app.use(genericErrorHandler);

  return app;
}
