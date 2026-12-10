import type { RequestHandler } from "express";
import helmet from "helmet";
import cors from "cors";

/**
 * Security headers on every response. Notable defaults for a shortener:
 * - Referrer-Policy: no-referrer. The destination site does not learn which
 *   page the visitor clicked the short link on (privacy by default).
 * - Strict-Transport-Security: browsers stay on HTTPS once they've seen it.
 * - X-Content-Type-Options: nosniff, X-Frame-Options: SAMEORIGIN.
 * - X-Powered-By is removed, so the stack isn't advertised.
 */
export const securityHeaders = (): RequestHandler => helmet();

/**
 * CORS for the API only (redirects and probes don't need it). Only listed
 * origins get Access-Control-Allow-Origin; everyone else gets no CORS
 * headers, so browsers block their cross-origin reads.
 */
export const createCors = (allowedOrigins: readonly string[]): RequestHandler =>
  cors({
    origin: allowedOrigins.length > 0 ? [...allowedOrigins] : false,
    methods: ["GET", "POST"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Api-Key", "X-Correlation-Id"],
    exposedHeaders: ["RateLimit", "RateLimit-Policy", "Retry-After", "X-Correlation-Id"],
    maxAge: 600, // cache preflights for 10 minutes
  });
