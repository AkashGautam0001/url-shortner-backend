import { createHash, timingSafeEqual } from "node:crypto";
import { initTRPC, TRPCError } from "@trpc/server";
import type { CreateExpressContextOptions } from "@trpc/server/adapters/express";
import { AppError, UnauthorizedError } from "../../utils/errors/app.error.js";
import logger from "../../config/logger.config.js";

export interface TrpcContext {
  /** Client IP as resolved by Express (respects TRUST_PROXY). */
  clientIp: string;
  isAdmin: boolean;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest();

/**
 * Constant-time comparison: a plain === returns faster the earlier the
 * strings differ, which leaks the token byte by byte to a patient attacker.
 * Hashing first makes both sides the same length.
 */
function isValidAdminToken(header: string | undefined, adminToken: string | undefined): boolean {
  if (!adminToken || !header?.startsWith("Bearer ")) return false;
  return timingSafeEqual(sha256(header.slice("Bearer ".length)), sha256(adminToken));
}

/** Admin API is disabled entirely when no ADMIN_API_TOKEN is configured. */
export const createContextFactory =
  (adminToken: string | undefined) =>
  ({ req }: CreateExpressContextOptions): TrpcContext => ({
    clientIp: req.ip ?? "unknown",
    isAdmin: isValidAdminToken(req.headers.authorization, adminToken),
  });

const t = initTRPC.context<TrpcContext>().create();

/**
 * Translates errors thrown by services into tRPC errors:
 * - AppError  -> its tRPC code (NOT_FOUND -> HTTP 404, etc.)
 * - TRPCError -> unchanged (e.g. input validation -> BAD_REQUEST)
 * - anything else -> INTERNAL_SERVER_ERROR with a generic message, so
 *   internal details (DB errors, stack traces) never reach the client.
 */
const errorMapper = t.middleware(async ({ next, path }) => {
  const result = await next();
  if (result.ok) return result;

  const cause = result.error.cause;

  if (cause instanceof AppError) {
    throw new TRPCError({ code: cause.trpcCode, message: cause.message, cause });
  }

  if (result.error.code === "INTERNAL_SERVER_ERROR") {
    logger.error(`tRPC ${path} failed`, {
      message: result.error.message,
      stack: (cause ?? result.error).stack,
    });
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Internal server error",
    });
  }

  return result;
});

export const router = t.router;

export const publicProcedure = t.procedure.use(errorMapper);

/** Interim admin guard (static bearer token) until real auth and roles land. */
export const adminProcedure = publicProcedure.use(({ ctx, next }) => {
  if (!ctx.isAdmin) throw new UnauthorizedError("Admin token required");
  return next();
});
