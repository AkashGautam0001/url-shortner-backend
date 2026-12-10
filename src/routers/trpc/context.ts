import { initTRPC, TRPCError } from "@trpc/server";
import { AppError } from "../../utils/errors/app.error.js";
import logger from "../../config/logger.config.js";

const t = initTRPC.create();

/**
 * Translates errors thrown by services into tRPC errors:
 * - AppError  -> matching tRPC code (NOT_FOUND -> HTTP 404, etc.)
 * - TRPCError -> unchanged (e.g. input validation -> BAD_REQUEST)
 * - anything else -> INTERNAL_SERVER_ERROR with a generic message, so
 *   internal details (DB errors, stack traces) never reach the client.
 */
const errorMapper = t.middleware(async ({ next, path }) => {
  const result = await next();
  if (result.ok) return result;

  const cause = result.error.cause;

  if (cause instanceof AppError) {
    throw new TRPCError({ code: cause.code, message: cause.message, cause });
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
