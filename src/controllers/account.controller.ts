import { userProcedure } from "../routers/trpc/context.js";
import type { AccountService } from "../services/account.service.js";
import type { UrlService } from "../services/url.service.js";
import { createKeySchema, revokeKeySchema } from "../validators/account.validator.js";

/** The caller's own account and API keys. Requires a user's key (not the admin token). */
export const createAccountController = (
  accounts: AccountService,
  urlService: UrlService,
  dailyLinkQuota: number,
) => ({
  /** Who am I, and how much of today's quota is used. */
  me: userProcedure("links:read").query(async ({ ctx }) => ({
    user: await accounts.getUser(ctx.user.id),
    key: { id: ctx.keyId, scopes: ctx.scopes },
    quota: {
      linksPerDay: ctx.user.linksPerDay ?? dailyLinkQuota,
      usedToday: await urlService.quotaUsed(ctx.user.id),
    },
  })),

  listKeys: userProcedure("keys:manage").query(({ ctx }) => accounts.listKeys(ctx.user.id)),

  /** The full key is in the response once and never again. */
  createKey: userProcedure("keys:manage")
    .input(createKeySchema)
    .mutation(({ input, ctx }) =>
      accounts.createKey({ userId: ctx.user.id, scopes: ctx.scopes }, input),
    ),

  revokeKey: userProcedure("keys:manage")
    .input(revokeKeySchema)
    .mutation(({ input, ctx }) => accounts.revokeKey(ctx.user.id, input.keyId)),
});
