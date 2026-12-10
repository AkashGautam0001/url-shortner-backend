import { describe, expect, it } from "vitest";
import { Validator } from "@seriousme/openapi-schema-validator";
import { buildOpenApiDocument, PROCEDURES } from "../../src/docs/openapi.js";
import { createTrpcRouter } from "../../src/routers/trpc/index.js";
import { createInMemoryService, TEST_BASE_URL } from "../fakes/in-memory.js";

const ctx = createInMemoryService();
const router = createTrpcRouter({
  urlService: ctx.service,
  links: ctx.links,
  moderation: ctx.moderation,
  accounts: ctx.accounts,
  analytics: ctx.analytics,
  anonymousLinks: true,
  dailyLinkQuota: 1000,
});
const procedures = router._def.procedures as unknown as Record<string, { _def: { type: string } }>;

describe("OpenAPI document", () => {
  const document = buildOpenApiDocument(TEST_BASE_URL);

  it("is a valid OpenAPI 3.1 document", async () => {
    const result = await new Validator().validate(document);
    expect(result.errors).toBeUndefined();
    expect(result.valid).toBe(true);
  });

  it("documents exactly the procedures the router has (no drift)", () => {
    expect(Object.keys(PROCEDURES).sort()).toEqual(Object.keys(procedures).sort());
  });

  it("uses GET for queries and POST for mutations, like tRPC", () => {
    for (const [name, procedure] of Object.entries(procedures)) {
      const path = document.paths[`/trpc/${name}`] as Record<string, unknown>;
      const method = procedure._def.type === "query" ? "get" : "post";
      expect(Object.keys(path), name).toEqual([method]);
    }
  });

  it("takes input schemas from the validators", () => {
    const create = (document.paths["/trpc/url.create"] as { post: { requestBody: unknown } }).post;
    expect(create.requestBody).toMatchObject({
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["originalUrl"],
            properties: {
              originalUrl: { type: "string" },
              alias: { type: "string" },
              expiresAt: { type: "string", format: "date-time" },
            },
          },
        },
      },
    });

    const list = (document.paths["/trpc/links.list"] as { get: { parameters: unknown[] } }).get;
    expect(list.parameters[0]).toMatchObject({ name: "input", in: "query", required: false });
  });

  it("marks only public procedures as callable without a key", () => {
    const security = (name: string) =>
      (document.paths[`/trpc/${name}`] as Record<string, { security: unknown[] }>)[
        PROCEDURES[name].type === "query" ? "get" : "post"
      ].security;

    expect(security("url.create")).toEqual([{}, { bearerAuth: [] }]);
    expect(security("links.list")).toEqual([{ bearerAuth: [] }]);
    expect(security("admin.rescan")).toEqual([{ bearerAuth: [] }]);
  });

  it("points at the configured base URL", () => {
    expect(document.servers).toEqual([{ url: TEST_BASE_URL }]);
  });
});
