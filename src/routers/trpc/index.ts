import { router } from "./context.js";
import { createUrlController } from "../../controllers/url.controller.js";
import { createAdminController } from "../../controllers/admin.controller.js";
import { createLinksController } from "../../controllers/links.controller.js";
import type { LinkService } from "../../services/link.service.js";
import type { UrlService } from "../../services/url.service.js";
import type { ModerationService } from "../../services/moderation.service.js";

export interface TrpcDependencies {
  urlService: UrlService;
  links: LinkService;
  moderation: ModerationService;
}

export const createTrpcRouter = (deps: TrpcDependencies) =>
  router({
    url: router(createUrlController(deps.urlService, deps.moderation)),
    links: router(createLinksController(deps.links)),
    admin: router(createAdminController(deps.moderation)),
  });

/** Import this type in TypeScript clients for end-to-end type safety. */
export type AppRouter = ReturnType<typeof createTrpcRouter>;
