import { NextFunction, Request, Response } from "express";
import { publicProcedure } from "../routers/trpc/context.js";
import { UrlRepository } from "../repositories/url.repository.js";
import { CacheRepository } from "../repositories/cache.repository.js";
import { UrlService } from "../services/url.service.js";
import { NotFoundError } from "../utils/errors/app.error.js";
import logger from "../config/logger.config.js";
import {
  createUrlSchema,
  getOriginalUrlSchema,
  SHORT_CODE_REGEX,
} from "../validators/url.validator.js";

const urlService = new UrlService(new UrlRepository(), new CacheRepository());

/**
 * tRPC procedures. Errors are not caught here on purpose: the errorMapper
 * middleware on publicProcedure turns them into the right tRPC/HTTP codes.
 */
export const urlController = {
  create: publicProcedure
    .input(createUrlSchema)
    .mutation(({ input }) => urlService.createShortUrl(input.originalUrl)),

  getOriginalUrl: publicProcedure
    .input(getOriginalUrlSchema)
    .query(({ input }) => urlService.getOriginalUrl(input.shortUrl)),
};

/**
 * GET /:shortUrl -> 302 redirect.
 *
 * 302 (not 301) so browsers don't cache the redirect, which keeps click
 * counts accurate and lets us disable or retarget a link later.
 */
export async function redirectUrl(
  req: Request<{ shortUrl: string }>,
  res: Response,
  _next: NextFunction,
) {
  const { shortUrl } = req.params;

  // Reject junk ("favicon.ico", "robots.txt", ...) without touching Redis or MongoDB.
  if (!SHORT_CODE_REGEX.test(shortUrl)) {
    throw new NotFoundError("Short URL not found");
  }

  // Throws NotFoundError -> error middleware -> 404.
  const { originalUrl } = await urlService.getOriginalUrl(shortUrl);

  // Count exactly one click, without making the user wait for the write.
  // A failed count is logged, not surfaced: the redirect matters more.
  // (Commit 9 moves this to an async Redis Stream pipeline.)
  urlService.recordClick(shortUrl).catch((error: unknown) => {
    logger.error("Failed to record click", {
      shortUrl,
      error: error instanceof Error ? error.message : String(error),
    });
  });

  res.set("Cache-Control", "private, no-store");
  res.redirect(302, originalUrl);
}
