import type { Request, RequestHandler, Response } from "express";
import { ipKeyGenerator, rateLimit, type Store } from "express-rate-limit";
import logger from "../config/logger.config.js";
import { getAuth } from "./auth.middleware.js";
import { rateLimited } from "../observability/metrics.js";

export interface RateLimitConfig {
  createPerMinute: number;
  apiPerMinute: number;
  redirectPerMinute: number;
  /** Budgets for requests made with an API key, counted per user. Default: the IP budgets. */
  userCreatePerMinute?: number;
  userApiPerMinute?: number;
}

/** Builds a shared store per limiter (Redis in production). Omit for in-memory. */
export type RateLimitStoreFactory = (prefix: string) => Store;

export interface RateLimiters {
  /** url.create: the expensive, spam-prone operation. */
  create: RequestHandler;
  /** url.report: same budget size as create, counted separately. */
  report: RequestHandler;
  /** Everything under /trpc and /api. */
  api: RequestHandler;
  /** GET /:shortCode, which also slows down enumeration of codes. */
  redirect: RequestHandler;
}

const MESSAGE = "Too many requests, please try again later";

const sendTooManyRequests = (limiter: string) => (req: Request, res: Response) => {
  rateLimited.inc({ limiter });
  logger.warn("Rate limit exceeded", {
    limiter,
    ip: req.ip,
    method: req.method,
    path: req.originalUrl.split("?")[0],
  });

  if (req.originalUrl.startsWith("/trpc/")) {
    // Same envelope tRPC uses for its own errors, so tRPC clients can parse it.
    res.status(429).json({
      error: {
        message: MESSAGE,
        code: -32029,
        data: { code: "TOO_MANY_REQUESTS", httpStatus: 429 },
      },
    });
    return;
  }
  res.status(429).json({ success: false, code: "TOO_MANY_REQUESTS", message: MESSAGE });
};

/**
 * Fixed-window limits per client IP (IPv6 grouped by /56, so one user can't
 * rotate through their own address block).
 *
 * - Keyed on req.ip, which is only correct when TRUST_PROXY matches the
 *   real number of proxies in front of the app.
 * - Fails OPEN: if Redis is down, requests are allowed rather than blocked,
 *   matching the rest of the app's degrade-don't-die behaviour.
 * - Sends RateLimit / RateLimit-Policy (IETF draft-8) and Retry-After headers.
 */
export function createRateLimiters(
  config: RateLimitConfig,
  storeFactory?: RateLimitStoreFactory,
): RateLimiters {
  /**
   * Requests with a valid API key are counted per USER, not per key or IP:
   * per key, someone could create ten keys for ten budgets; per IP, a
   * customer's servers behind one NAT would share a budget with strangers.
   * Everyone else is counted per IP (IPv6 grouped by /56).
   */
  const limiter = (name: string, ipLimit: number, userLimit = ipLimit) =>
    rateLimit({
      windowMs: 60_000,
      limit: (_req, res) => (getAuth(res).kind === "user" ? userLimit : ipLimit),
      keyGenerator: (req, res) => {
        const auth = getAuth(res);
        return auth.kind === "user" ? `user:${auth.user.id}` : ipKeyGenerator(req.ip ?? "", 56);
      },
      identifier: name,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      passOnStoreError: true,
      store: storeFactory?.(`rl:${name}:`),
      handler: sendTooManyRequests(name),
    });

  return {
    create: limiter("create", config.createPerMinute, config.userCreatePerMinute),
    report: limiter("report", config.createPerMinute),
    api: limiter("api", config.apiPerMinute, config.userApiPerMinute),
    redirect: limiter("redirect", config.redirectPerMinute),
  };
}
