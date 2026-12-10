import type { NextFunction, Request, Response } from "express";
import { publicProcedure } from "../routers/trpc/context.js";
import type { UrlService } from "../services/url.service.js";
import type { ModerationService } from "../services/moderation.service.js";
import { ForbiddenError, NotFoundError, UnauthorizedError } from "../utils/errors/app.error.js";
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
export const createRedirectHandler =
  (urlService: UrlService) =>
  async (req: Request<{ shortUrl: string }>, res: Response, _next: NextFunction) => {
    const { shortUrl } = req.params;

    // Reject junk ("favicon.ico", "robots.txt", ...) without touching Redis or MongoDB.
    if (!SHORT_CODE_REGEX.test(shortUrl)) {
      throw new NotFoundError("Short URL not found");
    }

    // Throws NotFoundError (404) or LinkBlockedError (410).
    const link = await urlService.getOriginalUrl(shortUrl);

    res.set("Cache-Control", "private, no-store");

    if (link.status === "flagged" && req.query.confirm !== "1") {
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

    // Count exactly one click, without making the user wait for the write.
    // A failed count is logged, not surfaced: the redirect matters more.
    urlService.recordClick(shortUrl).catch((error: unknown) => {
      logger.error("Failed to record click", {
        shortUrl,
        error: error instanceof Error ? error.message : String(error),
      });
    });

    res.redirect(302, link.originalUrl);
  };
