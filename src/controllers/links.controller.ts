import { adminProcedure } from "../routers/trpc/context.js";
import type { LinkService } from "../services/link.service.js";
import { linkRefSchema, listLinksSchema, updateLinkSchema } from "../validators/url.validator.js";

/**
 * Link management. Guarded by the admin token until user accounts exist;
 * then each procedure is scoped to the caller's own links.
 */
export const createLinksController = (links: LinkService) => ({
  get: adminProcedure.input(linkRefSchema).query(({ input }) => links.get(input.shortUrl)),

  /** Newest first, cursor-paginated: pass the previous page's nextCursor. */
  list: adminProcedure.input(listLinksSchema).query(({ input }) => links.list(input)),

  /** Change the destination, expiry or on/off switch. */
  update: adminProcedure
    .input(updateLinkSchema)
    .mutation(({ input: { shortUrl, ...changes } }) => links.update(shortUrl, changes)),

  /** Soft delete: the link answers 404 and its code is never reused. */
  delete: adminProcedure.input(linkRefSchema).mutation(({ input }) => links.delete(input.shortUrl)),
});
