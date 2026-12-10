import type { NextFunction, Request, Response } from "express";
import { publicProcedure } from "../routers/trpc/context.js";
import type { UrlService } from "../services/url.service.js";
import type { ClickTracker } from "../services/analytics.service.js";
import { redirects } from "../observability/metrics.js";
import type { ModerationService } from "../services/moderation.service.js";
import {
  AppError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from "../utils/errors/app.error.js";
import logger from "../config/logger.config.js";
import { INTERSTITIAL_CSP, renderInterstitial } from "../views/interstitial.js";
import {
  createUrlSchema,
  getOriginalUrlSchema,
  reportUrlSchema,
  SHORT_CODE_REGEX,
} from "../validators/url.validator.js";

/**
 * tRPC procedures. Errors are not caught here on purpose: the errorMapper
 * middleware on publicProcedure turns them into the right tRPC/HTTP codes.
 *
 * Services are injected (not created here) so tests can pass services
 * backed by in-memory fakes.
 */
export interface LinkCreationPolicy {
  /** Allow url.create without an API key (rate limited per IP). */
  anonymousLinks: boolean;
  /** Default daily link quota per user (a user's own linksPerDay overrides it). */
  dailyLinkQuota: number;
}

export const createUrlController = (
  urlService: UrlService,
  moderation: ModerationService,
  policy: LinkCreationPolicy,
) => ({
  /**
   * With an API key the link is owned by that user and counts against their
   * daily quota; without one it is anonymous (if allowed) and unowned.
   */
  create: publicProcedure.input(createUrlSchema).mutation(({ input, ctx }) => {
    const { auth } = ctx;
    let owner: { userId: string; linksPerDay: number } | undefined;

    if (auth.kind === "user") {
      if (!auth.scopes.includes("links:write")) {
        throw new ForbiddenError("This key lacks the links:write scope");
      }
      owner = {
        userId: auth.user.id,
        linksPerDay: auth.user.linksPerDay ?? policy.dailyLinkQuota,
      };
    } else if (auth.kind === "anonymous" && !policy.anonymousLinks) {
      throw new UnauthorizedError("An API key is required to create links");
    }

    return urlService.createShortUrl(input.originalUrl, {
      alias: input.alias,
      expiresAt: input.expiresAt,
      owner,
    });
  }),

  getOriginalUrl: publicProcedure
    .input(getOriginalUrlSchema)
    .query(({ input }) => urlService.getOriginalUrl(input.shortUrl)),

  /** Public abuse report ("this link is phishing"). */
  report: publicProcedure
    .input(reportUrlSchema)
    .mutation(({ input, ctx }) => moderation.report({ ...input, reporterIp: ctx.clientIp })),
});

/**
 * GET /:shortUrl
 *   active  -> 302 redirect
 *   flagged -> 200 warning page; "Continue" (?confirm=1) -> 302 redirect
 *   blocked -> 410 (LinkBlockedError), destination never revealed
 *
 * 302 (not 301) so browsers don't cache the redirect, which keeps click
 * counts accurate and lets us disable a link later.
 */
/**
 * Requests that are not a person following the link: browser prefetch and
 * prerender (Chrome's Speculation Rules, Safari's top-hit preloading) and HEAD
 * checks. They still get the redirect, but no click is recorded.
 */
const isPrefetch = (req: Request) =>
  req.method === "HEAD" ||
  /prefetch|prerender/i.test(req.get("sec-purpose") ?? req.get("purpose") ?? "");

export interface RedirectOptions {
  /** Header with the visitor's country set by the CDN/proxy (e.g. "cf-ipcountry"). */
  countryHeader?: string;
}

export const createRedirectHandler =
  (urlService: UrlService, clicks: ClickTracker, options: RedirectOptions = {}) =>
  async (req: Request<{ shortUrl: string }>, res: Response, _next: NextFunction) => {
    const { shortUrl } = req.params;

    // Reject junk ("favicon.ico", "robots.txt", ...) without touching Redis or MongoDB.
    if (!SHORT_CODE_REGEX.test(shortUrl)) {
      throw new NotFoundError("Short URL not found");
    }

    // Throws NotFoundError (404) or LinkBlockedError / LinkDisabledError / LinkExpiredError (410).
    let link;
    try {
      link = await urlService.getOriginalUrl(shortUrl);
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 404)
        redirects.inc({ outcome: "not_found" });
      if (error instanceof AppError && error.statusCode === 410) redirects.inc({ outcome: "gone" });
      throw error;
    }

    res.set("Cache-Control", "private, no-store");

    if (link.status === "flagged" && req.query.confirm !== "1") {
      redirects.inc({ outcome: "warning_page" });
      res
        .status(200)
        .set("Content-Security-Policy", INTERSTITIAL_CSP)
        .set("X-Robots-Tag", "noindex, nofollow")
        .type("html")
        .send(
          renderInterstitial({
            shortUrl,
            originalUrl: link.originalUrl,
            reasons: link.statusReason ? link.statusReason.split("; ") : [],
          }),
        );
      return;
    }

    // Record the click without making the visitor wait. Bots are recorded
    // (flagged) but not counted. A failure is logged: the redirect matters more.
    if (!isPrefetch(req)) {
      clicks
        .track({
          shortUrl,
          userAgent: req.get("user-agent"),
          referer: req.get("referer"),
          ip: req.ip,
          country: options.countryHeader ? req.get(options.countryHeader) : undefined,
        })
        .catch((error: unknown) => {
          logger.error("Failed to record click", {
            shortUrl,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }

    redirects.inc({ outcome: "redirect" });
    res.redirect(302, link.originalUrl);
  };
