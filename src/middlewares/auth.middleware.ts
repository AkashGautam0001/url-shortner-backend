import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestHandler, Response } from "express";
import { API_KEY_PREFIX, type Auth } from "../services/account.service.js";

export interface Authenticator {
  authenticate(apiKey: string): Promise<Auth>;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest();

/**
 * Constant-time comparison: a plain === returns faster the earlier the
 * strings differ, which leaks the token byte by byte to a patient attacker.
 * Hashing first makes both sides the same length.
 */
const isAdminToken = (token: string, adminToken: string | undefined) =>
  adminToken !== undefined && timingSafeEqual(sha256(token), sha256(adminToken));

/**
 * Resolves the caller once per request and stores it in res.locals, where
 * both the rate limiters (per-user budgets) and the tRPC context read it.
 *
 * - no Authorization header -> anonymous
 * - "Bearer <ADMIN_API_TOKEN>" -> admin token
 * - "Bearer ush_..." -> API key
 * - anything else -> invalid (rejected by tRPC, never treated as anonymous,
 *   so a client with a broken key finds out instead of silently losing access)
 */
export function createAuthMiddleware(deps: {
  accounts: Authenticator;
  adminToken?: string;
}): RequestHandler {
  return async (req, res, next) => {
    res.locals.auth = await resolve(req.headers.authorization, deps);
    next();
  };
}

async function resolve(
  header: string | undefined,
  { accounts, adminToken }: { accounts: Authenticator; adminToken?: string },
): Promise<Auth> {
  if (!header) return { kind: "anonymous" };
  if (!header.startsWith("Bearer ")) return { kind: "invalid", reason: "unknown" };

  const token = header.slice("Bearer ".length).trim();
  if (isAdminToken(token, adminToken)) return { kind: "admin-token" };
  if (token.startsWith(API_KEY_PREFIX)) return accounts.authenticate(token);
  return { kind: "invalid", reason: "unknown" };
}

export const getAuth = (res: Response): Auth =>
  (res.locals.auth as Auth | undefined) ?? { kind: "anonymous" };
