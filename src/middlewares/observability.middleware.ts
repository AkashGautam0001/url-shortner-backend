import { createHash, timingSafeEqual } from "node:crypto";
import { AsyncResource } from "node:async_hooks";
import type { Request, RequestHandler, Response } from "express";
import logger from "../config/logger.config.js";
import { httpRequestDuration, registry } from "../observability/metrics.js";
import { getAuth } from "./auth.middleware.js";

const TRPC_PROCEDURE_REGEX = /^\/trpc\/([A-Za-z]+\.[A-Za-z]+)$/;

/**
 * A low-cardinality name for the route that served the request, for metric
 * labels: "/:shortUrl", "/trpc/url.create", "/api/v1/ping". Never the raw
 * path: every short code would become its own time series. Anything that
 * didn't match a route (scanners probing random paths) is "unmatched".
 */
export function routeLabel(req: Request, procedures: ReadonlySet<string>): string {
  const path = req.originalUrl.split("?")[0];
  // Only real procedure names become labels, not whatever a client puts in the URL.
  const procedure = TRPC_PROCEDURE_REGEX.exec(path);
  if (procedure) return procedures.has(procedure[1]) ? `/trpc/${procedure[1]}` : "unmatched";
  if (req.route) return `${req.baseUrl}${req.route.path === "/" ? "" : req.route.path}`;
  if (path === "/openapi.json" || path.startsWith("/docs")) return "/docs";
  return "unmatched";
}

/** "error" for 5xx so alerts can key on it; "http" for the rest (one line per request). */
const levelFor = (status: number) => (status >= 500 ? "error" : "http");

/**
 * One access-log line and one latency observation per request, written when
 * the response has been sent. Query strings are never logged: tRPC GET
 * inputs and tokens can travel there.
 *
 * @param procedures the router's procedure names ("url.create", ...)
 */
export const createRequestObserver =
  (procedures: ReadonlySet<string>): RequestHandler =>
  (req, res, next) => {
    const start = process.hrtime.bigint();

    // 'finish' fires outside the request's async context; bind keeps the
    // correlation id (and the active trace) on the log line.
    const onFinish = AsyncResource.bind(() => {
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      const status = res.statusCode;
      const route = routeLabel(req, procedures);
      httpRequestDuration.observe({ method: req.method, route, status: String(status) }, seconds);

      const auth = getAuth(res);
      logger.log(levelFor(status), "request", {
        method: req.method,
        path: req.originalUrl.split("?")[0],
        route,
        status,
        durationMs: Math.round(seconds * 10_000) / 10,
        bytes: Number(res.get("content-length") ?? 0),
        ip: req.ip,
        userAgent: req.get("user-agent"),
        userId: auth.kind === "user" ? auth.user.id : undefined,
      });
    });

    res.once("finish", onFinish);
    next();
  };

const sha256 = (value: string) => createHash("sha256").update(value).digest();

/**
 * Prometheus scrape endpoint. With a token, the scraper must send
 * "Authorization: Bearer <token>"; metrics reveal traffic and internals,
 * so they shouldn't be public.
 */
export const createMetricsHandler =
  (token?: string): RequestHandler =>
  async (req: Request, res: Response) => {
    if (token) {
      const header = req.get("authorization") ?? "";
      const given = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
      if (!timingSafeEqual(sha256(given), sha256(token))) {
        res.status(401).set("WWW-Authenticate", "Bearer").json({
          success: false,
          code: "UNAUTHORIZED",
          message: "Metrics token required",
        });
        return;
      }
    }
    res
      .status(200)
      .set("Content-Type", registry.contentType)
      .set("Cache-Control", "no-store")
      .send(await registry.metrics());
  };
