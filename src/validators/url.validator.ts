import z from "zod";
import { serverConfig } from "../config/index.js";
import { REPORT_REASONS } from "../models/moderation.model.js";

/** Common browser/server limit; longer URLs are almost always abuse. */
export const MAX_URL_LENGTH = 2048;

/**
 * Anything that can be a short code: generated codes (7 base62 chars),
 * older shorter codes, and custom aliases (letters, digits, "-", "_").
 * Everything else (e.g. "favicon.ico", "robots.txt", path traversal
 * attempts) is rejected before we touch Redis or MongoDB.
 */
export const SHORT_CODE_REGEX = /^[0-9a-zA-Z_-]{1,32}$/;

/** Custom alias: 3-32 chars, letters/digits/"-"/"_", starting and ending with a letter or digit. */
export const ALIAS_REGEX = /^[0-9a-zA-Z](?:[0-9a-zA-Z_-]{1,30})[0-9a-zA-Z]$/;

export const aliasSchema = z
  .string()
  .trim()
  .regex(
    ALIAS_REGEX,
    "Alias must be 3-32 letters, digits, '-' or '_', starting and ending with a letter or digit",
  );

export const shortCodeSchema = z.string().regex(SHORT_CODE_REGEX, "Invalid short code");

/**
 * Single-segment paths the app serves (or will serve) itself. A link with
 * one of these codes would be shadowed by the route and never redirect, so
 * they can't be aliases (case-insensitive) and generated codes skip them.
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

/** Longest allowed lifetime for an expiring link. */
const MAX_EXPIRY_MS = 10 * 365 * 24 * 60 * 60 * 1000;

/** ISO 8601 timestamp with a timezone (e.g. "2027-01-31T23:59:59Z"), in the future. */
export const expiresAtSchema = z.iso
  .datetime({ offset: true, message: "Must be an ISO 8601 date-time with a timezone" })
  .transform((value) => new Date(value))
  .refine((date) => date.getTime() > Date.now(), "Expiry must be in the future")
  .refine(
    (date) => date.getTime() <= Date.now() + MAX_EXPIRY_MS,
    "Expiry must be at most 10 years ahead",
  );

export const createUrlSchema = z.object({
  originalUrl: originalUrlSchema,
  alias: aliasSchema.optional(),
  expiresAt: expiresAtSchema.optional(),
});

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

export const linkRefSchema = z.object({ shortUrl: shortCodeSchema });

const MAX_STATS_RANGE_MS = 366 * 24 * 60 * 60 * 1000;
const statsDate = z.iso
  .datetime({ offset: true, message: "Must be an ISO 8601 date-time with a timezone" })
  .transform((value) => new Date(value));

/** A [from, to) window of at most 366 days; both ends default (last 30 days). */
export const linkStatsSchema = z
  .object({ shortUrl: shortCodeSchema, from: statsDate.optional(), to: statsDate.optional() })
  .refine(({ from, to }) => !from || !to || from < to, {
    message: "'from' must be before 'to'",
    path: ["from"],
  })
  .refine(
    ({ from, to }) => !from || (to ?? new Date()).getTime() - from.getTime() <= MAX_STATS_RANGE_MS,
    { message: "The range can be at most 366 days", path: ["from"] },
  );

export const updateLinkSchema = z
  .object({
    shortUrl: shortCodeSchema,
    originalUrl: originalUrlSchema.optional(),
    /** null removes the expiry. */
    expiresAt: expiresAtSchema.nullable().optional(),
    disabled: z.boolean().optional(),
  })
  .refine(
    (input) =>
      input.originalUrl !== undefined ||
      input.expiresAt !== undefined ||
      input.disabled !== undefined,
    "Nothing to update: send originalUrl, expiresAt or disabled",
  );

export const listLinksSchema = z.object({
  limit: z.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).max(100).optional(),
  status: z.enum(["active", "flagged", "blocked"]).optional(),
  domain: z.string().trim().min(1).max(253).optional(),
});
