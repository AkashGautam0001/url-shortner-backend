import { authedProcedure } from "../routers/trpc/context.js";
import type { LinkService } from "../services/link.service.js";
import { linkRefSchema, listLinksSchema, updateLinkSchema } from "../validators/url.validator.js";

/**
 * Link management with an API key. Users see and change only their own
 * links; admins (role or admin token) see all.
 */
export const createLinksController = (links: LinkService) => ({
  get: authedProcedure("links:read")
    .input(linkRefSchema)
    .query(({ input, ctx }) => links.get(ctx.actor, input.shortUrl)),

  /** Newest first, cursor-paginated: pass the previous page's nextCursor. */
  list: authedProcedure("links:read")
    .input(listLinksSchema)
    .query(({ input, ctx }) => links.list(ctx.actor, input)),

  /** Change the destination, expiry or on/off switch. */
  update: authedProcedure("links:write")
    .input(updateLinkSchema)
    .mutation(({ input: { shortUrl, ...changes }, ctx }) =>
      links.update(ctx.actor, shortUrl, changes),
    ),

  /** Soft delete: the link answers 404 and its code is never reused. */
  delete: authedProcedure("links:write")
    .input(linkRefSchema)
    .mutation(({ input, ctx }) => links.delete(ctx.actor, input.shortUrl)),
});
