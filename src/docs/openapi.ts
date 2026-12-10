import z from "zod";
import {
  blockDomainSchema,
  createUrlSchema,
  getOriginalUrlSchema,
  linkRefSchema,
  linkStatsSchema,
  listLinksSchema,
  listReportsSchema,
  reportUrlSchema,
  resolveReportsSchema,
  setLinkStatusSchema,
  unblockDomainSchema,
  updateLinkSchema,
} from "../validators/url.validator.js";
import {
  createKeySchema,
  createUserSchema,
  revokeKeySchema,
  setUserStatusSchema,
  userRefSchema,
} from "../validators/account.validator.js";

type JsonSchema = Record<string, unknown>;

type Access = "public" | "key" | "user" | "admin";

interface ProcedureDoc {
  type: "query" | "mutation";
  summary: string;
  description?: string;
  access: Access;
  /** Scope the API key needs (key and user access). */
  scope?: "links:read" | "links:write" | "keys:manage";
  input?: z.ZodType;
  output?: JsonSchema;
  /** Error statuses this procedure can return, besides 400 and 429. */
  errors?: number[];
}

/**
 * Input schemas come from the same Zod validators the API runs, converted
 * with z.toJSONSchema, so the documented input can't drift from the real
 * one. "input" mode: the shape clients send, before transforms (dates are
 * ISO strings). Refinements that JSON Schema can't express (e.g. "from
 * before to") are described in the text instead.
 */
const toSchema = (schema: z.ZodType): JsonSchema => {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, {
    io: "input",
    unrepresentable: "any",
  }) as JsonSchema;
  return rest;
};

const shortLink: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    shortUrl: { type: "string", example: "xHyGJZL" },
    fullUrl: { type: "string", example: "https://sho.rt/xHyGJZL" },
    originalUrl: { type: "string", example: "https://example.com/some/long/path" },
    status: { type: "string", enum: ["active", "flagged", "blocked"] },
    warnings: { type: "array", items: { type: "string" } },
    expiresAt: { type: ["string", "null"], format: "date-time" },
    createdAt: { type: "string", format: "date-time" },
  },
};

const bucketList: JsonSchema = {
  type: "array",
  items: {
    type: "object",
    properties: { value: { type: "string" }, clicks: { type: "integer" } },
  },
};

const linkStats: JsonSchema = {
  type: "object",
  properties: {
    shortUrl: { type: "string" },
    from: { type: "string", format: "date-time" },
    to: { type: "string", format: "date-time" },
    totalClicks: { type: "integer", description: "All-time human clicks" },
    clicks: { type: "integer", description: "Human clicks in the range" },
    uniqueVisitors: { type: "integer", description: "Sum of daily unique visitors" },
    botClicks: { type: "integer" },
    timeseries: {
      type: "array",
      items: {
        type: "object",
        properties: { date: { type: "string", format: "date" }, clicks: { type: "integer" } },
      },
    },
    referrers: bucketList,
    countries: bucketList,
    devices: bucketList,
    browsers: bucketList,
    os: bucketList,
  },
};

/** Every tRPC procedure. A unit test fails if this list and the router disagree. */
export const PROCEDURES: Record<string, ProcedureDoc> = {
  "url.create": {
    type: "mutation",
    summary: "Create a short link",
    description:
      "Anonymous (if ANONYMOUS_LINKS is on) or with an API key that has links:write; keyed links are owned by the key's user and count against their daily quota. The destination goes through the safety checks.",
    access: "public",
    input: createUrlSchema,
    output: shortLink,
    errors: [401, 403, 409, 503],
  },
  "url.getOriginalUrl": {
    type: "query",
    summary: "Resolve a short code without redirecting (no click is recorded)",
    access: "public",
    input: getOriginalUrlSchema,
    errors: [404, 410],
  },
  "url.report": {
    type: "mutation",
    summary: "Report a link as phishing, malware or spam",
    access: "public",
    input: reportUrlSchema,
    errors: [404],
  },
  "links.get": {
    type: "query",
    summary: "One of your links",
    access: "key",
    scope: "links:read",
    input: linkRefSchema,
    errors: [401, 403, 404],
  },
  "links.list": {
    type: "query",
    summary: "Your links, newest first, cursor-paginated",
    access: "key",
    scope: "links:read",
    input: listLinksSchema,
    errors: [401, 403],
  },
  "links.update": {
    type: "mutation",
    summary: "Change a link's destination, expiry or on/off switch",
    access: "key",
    scope: "links:write",
    input: updateLinkSchema,
    errors: [401, 403, 404, 409, 410],
  },
  "links.delete": {
    type: "mutation",
    summary: "Soft-delete a link (its code is never reused)",
    access: "key",
    scope: "links:write",
    input: linkRefSchema,
    errors: [401, 403, 404],
  },
  "links.stats": {
    type: "query",
    summary: "Click analytics for one of your links",
    description:
      "`from`/`to` are ISO date-times; default the last 30 days, at most 366 days, `from` before `to`.",
    access: "key",
    scope: "links:read",
    input: linkStatsSchema,
    output: linkStats,
    errors: [401, 403, 404],
  },
  "account.me": {
    type: "query",
    summary: "Your account, the calling key and today's quota usage",
    access: "user",
    scope: "links:read",
    errors: [401, 403],
  },
  "account.listKeys": {
    type: "query",
    summary: "Your API keys (never their secrets)",
    access: "user",
    scope: "keys:manage",
    errors: [401, 403],
  },
  "account.createKey": {
    type: "mutation",
    summary: "Create an API key (the key is returned once)",
    description: "A key can only grant scopes it has itself.",
    access: "user",
    scope: "keys:manage",
    input: createKeySchema,
    errors: [401, 403],
  },
  "account.revokeKey": {
    type: "mutation",
    summary: "Revoke one of your API keys",
    access: "user",
    scope: "keys:manage",
    input: revokeKeySchema,
    errors: [401, 403, 404],
  },
  "admin.createUser": {
    type: "mutation",
    summary: "Create a user and their first API key",
    access: "admin",
    input: createUserSchema,
    errors: [401, 403, 409],
  },
  "admin.getUser": {
    type: "query",
    summary: "Get a user",
    access: "admin",
    input: userRefSchema,
    errors: [401, 403, 404],
  },
  "admin.setUserStatus": {
    type: "mutation",
    summary: "Suspend or reactivate a user (all their keys at once)",
    access: "admin",
    input: setUserStatusSchema,
    errors: [401, 403, 404],
  },
  "admin.blockDomain": {
    type: "mutation",
    summary: "Block a domain and its subdomains, including existing links",
    access: "admin",
    input: blockDomainSchema,
    errors: [401, 403],
  },
  "admin.unblockDomain": {
    type: "mutation",
    summary: "Allow new links to a domain again",
    access: "admin",
    input: unblockDomainSchema,
    errors: [401, 403],
  },
  "admin.setLinkStatus": {
    type: "mutation",
    summary: "Set a link's moderation status",
    access: "admin",
    input: setLinkStatusSchema,
    errors: [401, 403, 404],
  },
  "admin.listReports": {
    type: "query",
    summary: "Abuse reports, newest first",
    access: "admin",
    input: listReportsSchema,
    errors: [401, 403],
  },
  "admin.resolveReports": {
    type: "mutation",
    summary: "Close a link's open reports",
    access: "admin",
    input: resolveReportsSchema,
    errors: [401, 403],
  },
  "admin.rescan": {
    type: "mutation",
    summary: "Run one Safe Browsing re-scan batch now",
    access: "admin",
    errors: [401, 403],
  },
};

const ACCESS_TEXT: Record<Access, string> = {
  public: "No key needed (an API key is optional and, if sent, must be valid).",
  key: "API key with the scope below, or admin. Users only see their own links (others answer 404).",
  user: "A user's API key with the scope below (not the admin token).",
  admin: "ADMIN_API_TOKEN or the API key of a user with the admin role.",
};

const STATUS_TEXT: Record<number, string> = {
  400: "Invalid input",
  401: "Missing, invalid or revoked credentials",
  403: "Missing scope, suspended account, or not an admin",
  404: "Not found (or not yours)",
  409: "Conflict (alias taken, email taken, or a concurrent change)",
  410: "Link blocked, disabled or expired",
  429: "Rate limit or daily quota exceeded",
  503: "Temporarily unavailable (e.g. Redis down during create)",
};

const errorResponse = (status: number) => ({
  description: STATUS_TEXT[status] ?? "Error",
  content: { "application/json": { schema: { $ref: "#/components/schemas/TrpcError" } } },
});

function operation(name: string, doc: ProcedureDoc) {
  const [tag] = name.split(".");
  const scopeLine = doc.scope ? `\n\nScope: \`${doc.scope}\`.` : "";
  const op: Record<string, unknown> = {
    operationId: name,
    tags: [tag],
    summary: doc.summary,
    description: `${doc.description ? `${doc.description}\n\n` : ""}${ACCESS_TEXT[doc.access]}${scopeLine}`,
    security: doc.access === "public" ? [{}, { bearerAuth: [] }] : [{ bearerAuth: [] }],
    responses: {
      200: {
        description: "OK",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                result: {
                  type: "object",
                  properties: { data: doc.output ?? { type: "object" } },
                },
              },
            },
          },
        },
      },
      ...Object.fromEntries(
        [400, ...(doc.errors ?? []), 429]
          .sort((a, b) => a - b)
          .map((status) => [status, errorResponse(status)]),
      ),
    },
  };

  if (doc.input) {
    const schema = toSchema(doc.input);
    if (doc.type === "mutation") {
      op.requestBody = { required: true, content: { "application/json": { schema } } };
    } else {
      // tRPC queries take their input as URL-encoded JSON in ?input=.
      op.parameters = [
        {
          name: "input",
          in: "query",
          required: Array.isArray(schema.required) && schema.required.length > 0,
          description: "The input object, JSON-encoded",
          content: { "application/json": { schema } },
        },
      ];
    }
  }
  return op;
}

const plain = (description: string, extra: Record<string, unknown> = {}) => ({
  description,
  ...extra,
});

/** The OpenAPI 3.1 document for the whole HTTP surface. */
export function buildOpenApiDocument(baseUrl: string) {
  const paths: Record<string, unknown> = {};
  for (const [name, doc] of Object.entries(PROCEDURES)) {
    paths[`/trpc/${name}`] = { [doc.type === "query" ? "get" : "post"]: operation(name, doc) };
  }

  paths["/{shortCode}"] = {
    get: {
      operationId: "redirect",
      tags: ["redirect"],
      summary: "Follow a short link",
      description:
        "Records a click (bots, prefetch and HEAD requests are not counted) and redirects. Flagged links show a warning page first; `?confirm=1` continues.",
      parameters: [
        { name: "shortCode", in: "path", required: true, schema: { type: "string" } },
        { name: "confirm", in: "query", required: false, schema: { type: "string", enum: ["1"] } },
      ],
      responses: {
        302: plain("Redirect to the destination", {
          headers: { Location: { schema: { type: "string" } } },
        }),
        200: plain("Warning page for a flagged link", {
          content: { "text/html": { schema: { type: "string" } } },
        }),
        404: plain("Unknown or deleted code"),
        410: plain("Blocked, disabled or expired link"),
        429: plain("Rate limited"),
      },
    },
  };
  paths["/health"] = {
    get: {
      operationId: "health",
      tags: ["operations"],
      summary: "Liveness: 200 while the process runs",
      responses: { 200: plain("Alive") },
    },
  };
  paths["/ready"] = {
    get: {
      operationId: "ready",
      tags: ["operations"],
      summary: "Readiness: MongoDB (critical) and Redis (optional)",
      responses: { 200: plain("Ready or degraded"), 503: plain("Not ready or shutting down") },
    },
  };
  paths["/metrics"] = {
    get: {
      operationId: "metrics",
      tags: ["operations"],
      summary: "Prometheus metrics (METRICS_TOKEN as bearer token, if set)",
      security: [{ metricsToken: [] }],
      responses: {
        200: plain("Prometheus text format", {
          content: { "text/plain": { schema: { type: "string" } } },
        }),
        401: plain("Missing or wrong token"),
      },
    },
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "URL Shortener API",
      version: "1.0.0",
      description:
        "Short links with safety checks, ownership and click analytics. The API is tRPC over HTTP: queries are `GET /trpc/<name>?input=<JSON>`, mutations are `POST /trpc/<name>` with a JSON body. Successful responses are wrapped in `{ result: { data } }`. Send `Authorization: Bearer <API key>`.",
    },
    servers: [{ url: baseUrl }],
    tags: [
      { name: "url", description: "Create, resolve and report links" },
      { name: "links", description: "Manage your links and read their stats" },
      { name: "account", description: "Your account and API keys" },
      { name: "admin", description: "Moderation and user administration" },
      { name: "redirect", description: "The public redirect" },
      { name: "operations", description: "Probes and metrics" },
    ],
    paths,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "An API key (ush_...) or, for admin procedures, ADMIN_API_TOKEN",
        },
        metricsToken: { type: "http", scheme: "bearer", description: "METRICS_TOKEN" },
      },
      schemas: {
        TrpcError: {
          type: "object",
          properties: {
            error: {
              type: "object",
              properties: {
                message: { type: "string" },
                code: { type: "integer", description: "JSON-RPC error code" },
                data: {
                  type: "object",
                  properties: {
                    code: { type: "string", example: "NOT_FOUND" },
                    httpStatus: { type: "integer", example: 404 },
                    path: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}
