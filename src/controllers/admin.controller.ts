import { adminProcedure } from "../routers/trpc/context.js";
import type { ModerationService } from "../services/moderation.service.js";
import type { AccountService } from "../services/account.service.js";
import {
  createUserSchema,
  setUserStatusSchema,
  userRefSchema,
} from "../validators/account.validator.js";
import {
  blockDomainSchema,
  listReportsSchema,
  resolveReportsSchema,
  setLinkStatusSchema,
  unblockDomainSchema,
} from "../validators/url.validator.js";

/** Admin endpoints: the ADMIN_API_TOKEN or a user with the admin role. */
export const createAdminController = (moderation: ModerationService, accounts: AccountService) => ({
  /** Creates a user and returns their first API key (shown once). */
  createUser: adminProcedure
    .input(createUserSchema)
    .mutation(({ input }) => accounts.createUser(input)),

  getUser: adminProcedure.input(userRefSchema).query(({ input }) => accounts.getUser(input.userId)),

  /** Suspending a user stops all their keys at once; their links keep working. */
  setUserStatus: adminProcedure
    .input(setUserStatusSchema)
    .mutation(({ input }) => accounts.setUserStatus(input.userId, input.status)),

  /** Blocks the domain and all its subdomains, including links that already exist. */
  blockDomain: adminProcedure
    .input(blockDomainSchema)
    .mutation(({ input }) => moderation.blockDomain(input.domain, input.reason)),

  unblockDomain: adminProcedure
    .input(unblockDomainSchema)
    .mutation(({ input }) => moderation.unblockDomain(input.domain)),

  setLinkStatus: adminProcedure
    .input(setLinkStatusSchema)
    .mutation(({ input }) => moderation.setLinkStatus(input.shortUrl, input.status, input.reason)),

  listReports: adminProcedure
    .input(listReportsSchema)
    .query(({ input }) => moderation.listReports(input.status, input.limit)),

  resolveReports: adminProcedure
    .input(resolveReportsSchema)
    .mutation(({ input }) => moderation.resolveReports(input.shortUrl)),

  /** Runs one re-scan batch now (the scheduled job does this periodically). */
  rescan: adminProcedure.mutation(() => moderation.rescan()),
});
