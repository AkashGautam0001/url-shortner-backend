import type { NextFunction, Request, Response } from "express";
import { publicProcedure } from "../routers/trpc/context.js";
import type { UrlService } from "../services/url.service.js";
import { NotFoundError } from "../utils/errors/app.error.js";
import logger from "../config/logger.config.js";
import {
  createUrlSchema,
  getOriginalUrlSchema,
  SHORT_CODE_REGEX,
} from "../validators/url.validator.js";

/**
 * tRPC procedures. Errors are not caught here on purpose: the errorMapper
 * middleware on publicProcedure turns them into the right tRPC/HTTP codes.
 *
 * The service is injected (not created here) so tests can pass a service
 * backed by in-memory fakes.
 */
export const createUrlController = (urlService: UrlService) => ({
  create: publicProcedure
    .input(createUrlSchema)
    .mutation(({ input }) => urlService.createShortUrl(input.originalUrl)),

  getOriginalUrl: publicProcedure
    .input(getOriginalUrlSchema)
    .query(({ input }) => urlService.getOriginalUrl(input.shortUrl)),
});

/**
 * GET /:shortUrl -> 302 redirect.
 *
 * 302 (not 301) so browsers don't cache the redirect, which keeps click
 * counts accurate and lets us disable or retarget a link later.
 */
export const createRedirectHandler =
  (urlService: UrlService) =>
  async (req: Request<{ shortUrl: string }>, res: Response, _next: NextFunction) => {
    const { shortUrl } = req.params;

    // Reject junk ("favicon.ico", "robots.txt", ...) without touching Redis or MongoDB.
    if (!SHORT_CODE_REGEX.test(shortUrl)) {
      throw new NotFoundError("Short URL not found");
    }

    // Throws NotFoundError -> error middleware -> 404.
    const { originalUrl } = await urlService.getOriginalUrl(shortUrl);

    // Count exactly one click, without making the user wait for the write.
    // A failed count is logged, not surfaced: the redirect matters more.
    urlService.recordClick(shortUrl).catch((error: unknown) => {
      logger.error("Failed to record click", {
        shortUrl,
        error: error instanceof Error ? error.message : String(error),
      });
    });

    res.set("Cache-Control", "private, no-store");
    res.redirect(302, originalUrl);
  };
