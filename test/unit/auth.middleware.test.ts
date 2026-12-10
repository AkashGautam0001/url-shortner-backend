import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { createAuthMiddleware, getAuth } from "../../src/middlewares/auth.middleware.js";
import type { Auth } from "../../src/services/account.service.js";

const ADMIN_TOKEN = "test-admin-token-0123456789abcdef0123";

/** adminToken null = none configured (undefined would pick up the default). */
async function authFor(header: string | undefined, adminToken: string | null = ADMIN_TOKEN) {
  const authenticate = vi.fn(async (): Promise<Auth> => ({ kind: "invalid", reason: "revoked" }));
  const middleware = createAuthMiddleware({
    accounts: { authenticate },
    adminToken: adminToken ?? undefined,
  });
  const req = { headers: { authorization: header } } as unknown as Request;
  const res = { locals: {} } as Response;
  const next = vi.fn();

  await middleware(req, res, next);

  expect(next).toHaveBeenCalledOnce();
  return { auth: getAuth(res), authenticate };
}

describe("auth middleware", () => {
  it("treats a request without a header as anonymous", async () => {
    expect((await authFor(undefined)).auth).toEqual({ kind: "anonymous" });
  });

  it("recognises the admin token", async () => {
    expect((await authFor(`Bearer ${ADMIN_TOKEN}`)).auth).toEqual({ kind: "admin-token" });
  });

  it("never matches the admin token when none is configured", async () => {
    expect((await authFor(`Bearer ${ADMIN_TOKEN}`, null)).auth.kind).toBe("invalid");
  });

  it("passes ush_ keys to the account service", async () => {
    const { auth, authenticate } = await authFor("Bearer ush_abc");

    expect(authenticate).toHaveBeenCalledWith("ush_abc");
    expect(auth).toEqual({ kind: "invalid", reason: "revoked" });
  });

  it.each([
    ["another scheme", `Basic ${ADMIN_TOKEN}`],
    ["an unknown bearer token", "Bearer something-else"],
  ])("marks %s as invalid instead of anonymous", async (_name, header) => {
    const { auth, authenticate } = await authFor(header);

    expect(auth).toEqual({ kind: "invalid", reason: "unknown" });
    expect(authenticate).not.toHaveBeenCalled();
  });
});
