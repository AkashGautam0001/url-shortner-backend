import { adminProcedure } from "../routers/trpc/context.js";
import type { ModerationService } from "../services/moderation.service.js";
import {
  blockDomainSchema,
  listReportsSchema,
  resolveReportsSchema,
  setLinkStatusSchema,
  unblockDomainSchema,
} from "../validators/url.validator.js";

/** Moderation endpoints. Every procedure requires `Authorization: Bearer <ADMIN_API_TOKEN>`. */
export const createAdminController = (moderation: ModerationService) => ({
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
