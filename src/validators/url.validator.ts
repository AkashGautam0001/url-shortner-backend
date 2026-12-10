import z from "zod";
import { serverConfig } from "../config/index.js";
import { REPORT_REASONS } from "../models/moderation.model.js";

/** Common browser/server limit; longer URLs are almost always abuse. */
export const MAX_URL_LENGTH = 2048;

/**
 * Short codes are base62 today. Anything else (e.g. "favicon.ico",
 * "robots.txt", path traversal attempts) is rejected before we touch
 * Redis or MongoDB.
 */
export const SHORT_CODE_REGEX = /^[0-9a-zA-Z]{1,16}$/;

export const shortCodeSchema = z.string().regex(SHORT_CODE_REGEX, "Invalid short code");

/**
 * Single-segment paths the app serves itself. They are valid base62, so the
 * counter would eventually generate them; such a link would be shadowed by
 * the route and never redirect. The service skips these codes.
 */
export const RESERVED_SHORT_CODES: ReadonlySet<string> = new Set([
  "health",
  "ready",
  "metrics",
  "api",
  "trpc",
  "admin",
  "docs",
]);

const ownHostname = new URL(serverConfig.BASE_URL).hostname.toLowerCase();

/**
 * Destination URL rules (first line of defence against malicious links):
 * - only http/https: blocks javascript:, data:, file:, vbscript: (XSS / local-file tricks)
 * - no embedded credentials: blocks "https://yourbank.com@evil.com" phishing
 * - not our own domain: prevents redirect loops and short-link chaining
 * - bounded length
 */
export const originalUrlSchema = z
  .string()
  .trim()
  .min(1, "URL is required")
  .max(MAX_URL_LENGTH, `URL must be at most ${MAX_URL_LENGTH} characters`)
  .pipe(z.url({ protocol: /^https?$/, message: "Must be a valid http(s) URL" }))
  .superRefine((value, ctx) => {
    // Zod still runs refinements after the url() check above fails, so
    // guard against unparseable input instead of letting new URL() throw.
    if (!URL.canParse(value)) return;
    const url = new URL(value);

    if (url.username || url.password) {
      ctx.addIssue({
        code: "custom",
        message: "URLs with embedded credentials are not allowed",
      });
    }

    if (url.hostname.toLowerCase() === ownHostname) {
      ctx.addIssue({
        code: "custom",
        message: "Cannot shorten a URL that points to this service",
      });
    }
  });

export const createUrlSchema = z.object({ originalUrl: originalUrlSchema });

export const getOriginalUrlSchema = z.object({ shortUrl: shortCodeSchema });

export const reportUrlSchema = z.object({
  shortUrl: shortCodeSchema,
  reason: z.enum(REPORT_REASONS),
  details: z.string().trim().max(500).optional(),
});

const domainInput = z.string().trim().min(1).max(253);
const adminReason = z.string().trim().min(3).max(200);

export const blockDomainSchema = z.object({ domain: domainInput, reason: adminReason });

export const unblockDomainSchema = z.object({ domain: domainInput });

export const setLinkStatusSchema = z.object({
  shortUrl: shortCodeSchema,
  status: z.enum(["active", "flagged", "blocked"]),
  reason: adminReason.optional(),
});

export const listReportsSchema = z.object({
  status: z.enum(["open", "resolved"]).default("open"),
  limit: z.number().int().min(1).max(200).default(50),
});

export const resolveReportsSchema = z.object({ shortUrl: shortCodeSchema });
