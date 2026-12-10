import { router } from "./context.js";
import { createUrlController } from "../../controllers/url.controller.js";
import type { UrlService } from "../../services/url.service.js";

export const createTrpcRouter = (deps: { urlService: UrlService }) =>
  router({
    url: router(createUrlController(deps.urlService)),
  });

/** Import this type in TypeScript clients for end-to-end type safety. */
export type AppRouter = ReturnType<typeof createTrpcRouter>;
