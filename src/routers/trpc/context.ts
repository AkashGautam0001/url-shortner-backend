import { initTRPC, TRPCError } from "@trpc/server";
import type { CreateExpressContextOptions } from "@trpc/server/adapters/express";
import { getAuth } from "../../middlewares/auth.middleware.js";
import type { ApiKeyScope } from "../../models/account.model.js";
import type { Auth } from "../../services/account.service.js";
import type { Actor } from "../../services/link.service.js";
import { AppError, ForbiddenError, UnauthorizedError } from "../../utils/errors/app.error.js";
import logger from "../../config/logger.config.js";

export interface TrpcContext {
  /** Client IP as resolved by Express (respects TRUST_PROXY). */
  clientIp: string;
  /** Resolved by the auth middleware before rate limiting. */
  auth: Auth;
}

export const createContext = ({ req, res }: CreateExpressContextOptions): TrpcContext => ({
  clientIp: req.ip ?? "unknown",
  auth: getAuth(res),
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

/** A credential that was sent but isn't valid is an error on every procedure. */
const rejectInvalidCredentials = t.middleware(({ ctx, next }) => {
  if (ctx.auth.kind === "invalid") {
    if (ctx.auth.reason === "suspended") throw new ForbiddenError("This account is suspended");
    throw new UnauthorizedError("Invalid, revoked or unrecognised credentials");
  }
  return next();
});

/** Anyone; ctx.auth says who (anonymous, user, admin token). */
export const publicProcedure = t.procedure.use(errorMapper).use(rejectInvalidCredentials);

const ALL_SCOPES: readonly ApiKeyScope[] = ["links:read", "links:write", "keys:manage"];

const isAdmin = (auth: Auth) =>
  auth.kind === "admin-token" || (auth.kind === "user" && auth.user.role === "admin");

/**
 * Requires an API key (or the admin token) with the given scope. Adds
 * ctx.actor: who the action is for, and whether they may see all links.
 */
export const authedProcedure = (scope: ApiKeyScope) =>
  publicProcedure.use(({ ctx, next }) => {
    const { auth } = ctx;
    if (auth.kind !== "user" && auth.kind !== "admin-token") {
      throw new UnauthorizedError("An API key is required");
    }
    const scopes = auth.kind === "user" ? auth.scopes : ALL_SCOPES;
    if (!scopes.includes(scope)) throw new ForbiddenError(`This key lacks the ${scope} scope`);

    const actor: Actor =
      auth.kind === "user" ? { userId: auth.user.id, isAdmin: isAdmin(auth) } : { isAdmin: true };
    return next({ ctx: { actor } });
  });

/** Requires a user's API key (not the admin token, which belongs to no user). */
export const userProcedure = (scope: ApiKeyScope) =>
  publicProcedure.use(({ ctx, next }) => {
    const { auth } = ctx;
    if (auth.kind !== "user") throw new UnauthorizedError("A user API key is required");
    if (!auth.scopes.includes(scope)) throw new ForbiddenError(`This key lacks the ${scope} scope`);
    return next({ ctx: { user: auth.user, keyId: auth.keyId, scopes: auth.scopes } });
  });

/**
 * Moderation and account administration: the admin token, or a user with
 * the admin role. Every call is logged with who made it (audit trail).
 */
export const adminProcedure = publicProcedure.use(({ ctx, path, type, next }) => {
  if (!isAdmin(ctx.auth)) {
    if (ctx.auth.kind === "user") throw new ForbiddenError("Admin role required");
    throw new UnauthorizedError("Admin access required");
  }
  logger.info("Admin action", {
    path,
    type,
    actor: ctx.auth.kind === "user" ? `user:${ctx.auth.user.id}` : "admin-token",
  });
  return next();
});
