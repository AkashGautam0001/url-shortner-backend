import { router } from "./context.js";
import { createUrlController } from "../../controllers/url.controller.js";
import { createAdminController } from "../../controllers/admin.controller.js";
import { createLinksController } from "../../controllers/links.controller.js";
import { createAccountController } from "../../controllers/account.controller.js";
import type { AccountService } from "../../services/account.service.js";
import type { AnalyticsService } from "../../services/analytics.service.js";
import type { LinkService } from "../../services/link.service.js";
import type { UrlService } from "../../services/url.service.js";
import type { ModerationService } from "../../services/moderation.service.js";

export interface TrpcDependencies {
  urlService: UrlService;
  links: LinkService;
  moderation: ModerationService;
  accounts: AccountService;
  analytics: AnalyticsService;
  /** Whether url.create works without an API key. */
  anonymousLinks: boolean;
  /** Default per-user daily link quota. */
  dailyLinkQuota: number;
}

export const createTrpcRouter = (deps: TrpcDependencies) =>
  router({
    url: router(
      createUrlController(deps.urlService, deps.moderation, {
        anonymousLinks: deps.anonymousLinks,
        dailyLinkQuota: deps.dailyLinkQuota,
      }),
    ),
    links: router(createLinksController(deps.links, deps.analytics)),
    account: router(createAccountController(deps.accounts, deps.urlService, deps.dailyLinkQuota)),
    admin: router(createAdminController(deps.moderation, deps.accounts)),
  });

/** Import this type in TypeScript clients for end-to-end type safety. */
export type AppRouter = ReturnType<typeof createTrpcRouter>;
