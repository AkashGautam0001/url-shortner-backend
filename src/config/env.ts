import z from "zod";

/**
 * Values that have a safe local default in development but MUST be set
 * explicitly in production, so a missing variable can never silently
 * point production at localhost or an unauthenticated Redis.
 */
const REQUIRED_IN_PRODUCTION = [
  "MONGO_URI",
  "REDIS_PASSWORD",
  "BASE_URL",
  "IP_HASH_SECRET",
  "SHORT_CODE_SECRET",
] as const;

const port = z.coerce.number().int().min(1).max(65_535);
const milliseconds = z.coerce.number().int().min(0).max(120_000);
const perMinute = z.coerce.number().int().min(1).max(100_000);

/** "https://app.example.com" style origins: scheme + host (+ port), nothing else. */
const ORIGIN_REGEX = /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/i;

const corsOrigins = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  )
  .pipe(
    z.array(
      z
        .string()
        .refine((origin) => origin !== "*", "Wildcard '*' is not allowed; list origins explicitly")
        .refine(
          (origin) => origin === "*" || ORIGIN_REGEX.test(origin),
          "Must be an origin like https://app.example.com (no path or trailing slash)",
        ),
    ),
  );

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: port.default(3001),

  MONGO_URI: z
    .string()
    .regex(/^mongodb(\+srv)?:\/\/.+/, "Must be a mongodb:// or mongodb+srv:// URI")
    .default("mongodb://localhost:27017/url-shortner"),

  REDIS_HOST: z.string().min(1).default("localhost"),
  REDIS_PORT: port.default(6379),
  REDIS_USERNAME: z.string().min(1).default("default"),
  REDIS_PASSWORD: z.string().min(1).optional(),
  REDIS_COUNTER_KEY: z.string().min(1).default("counter"),

  /**
   * Key for shuffling counter ids into short codes. Never change it once
   * links exist: new ids would map to different codes, and every one that
   * hits an existing code costs a retry.
   */
  SHORT_CODE_SECRET: z
    .string()
    .min(32, "Must be at least 32 characters")
    .default("development-only-short-code-secret"),
  /** Ids each instance reserves from Redis at a time (1 = one INCRBY per link). */
  ID_BLOCK_SIZE: z.coerce.number().int().min(1).max(10_000).default(100),

  BASE_URL: z
    .url({ protocol: /^https?$/, message: "Must be an http(s) URL" })
    .default("http://localhost:3001")
    .transform((url) => url.replace(/\/+$/, "")),

  /** Max time to drain in-flight requests and close connections before forcing exit. */
  SHUTDOWN_TIMEOUT_MS: milliseconds.default(10_000),
  /** Time to keep serving after readiness turns 503, so load balancers stop routing first. */
  SHUTDOWN_DELAY_MS: milliseconds.default(0),

  /**
   * Number of reverse proxies in front of the app (load balancer, ingress).
   * Express then takes the client IP from X-Forwarded-For, skipping that
   * many hops. 0 = use the socket address. Never "trust all": clients
   * could spoof X-Forwarded-For and dodge rate limits.
   */
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),

  /** Comma-separated browser origins allowed to call the API. Empty = no CORS. */
  CORS_ORIGINS: corsOrigins,

  /** Per client IP, per minute. */
  RATE_LIMIT_CREATE_PER_MINUTE: perMinute.default(10),
  RATE_LIMIT_API_PER_MINUTE: perMinute.default(120),
  RATE_LIMIT_REDIRECT_PER_MINUTE: perMinute.default(300),
  /** Per user (requests with an API key), per minute, shared by all of a user's keys. */
  RATE_LIMIT_USER_CREATE_PER_MINUTE: perMinute.default(60),
  RATE_LIMIT_USER_API_PER_MINUTE: perMinute.default(600),

  /** Links a user may create per UTC day, unless their account sets its own limit. */
  DAILY_LINK_QUOTA: z.coerce.number().int().min(1).max(1_000_000).default(1000),
  /** Allow url.create without an API key ("false" = keys required). */
  ANONYMOUS_LINKS: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),

  /** Run the click worker in this process ("false" = only a separate worker deployment does). */
  CLICK_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  /** Click events read and written per batch. */
  CLICK_BATCH_SIZE: z.coerce.number().int().min(1).max(10_000).default(500),
  /** Cap on unprocessed click events kept in Redis; past it the oldest are dropped. */
  CLICK_STREAM_MAX_LENGTH: z.coerce.number().int().min(1_000).max(100_000_000).default(1_000_000),
  /**
   * Header with the visitor's ISO country code, set by your CDN or proxy
   * (e.g. "cf-ipcountry" on Cloudflare). Unset = no country stats. Only set
   * it if the proxy overwrites the header, or clients can fake it.
   */
  GEO_COUNTRY_HEADER: z
    .string()
    .regex(/^[A-Za-z0-9-]+$/, "Must be a header name")
    .transform((value) => value.toLowerCase())
    .optional(),

  /**
   * Least severe log level written. "http" includes one line per request;
   * "info" drops those (useful at very high traffic).
   */
  LOG_LEVEL: z.enum(["error", "warn", "info", "http", "debug"]).default("http"),
  /** Also write rotating log files under logs/. Off by default: containers log to stdout. */
  LOG_FILES: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  /**
   * Bearer token Prometheus must send to read /metrics. Unset: /metrics is
   * open outside production and disabled in production.
   */
  METRICS_TOKEN: z.string().min(16, "Must be at least 16 characters").optional(),
  /** Serve the OpenAPI document (/openapi.json) and Swagger UI (/docs). */
  API_DOCS_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),

  /** Google Safe Browsing API key. Unset = reputation checks and re-scans are skipped. */
  SAFE_BROWSING_API_KEY: z.string().min(10).optional(),
  /**
   * Bootstrap bearer token for admin.* procedures (creating the first users).
   * Unset = only users with the admin role can call admin.*.
   */
  ADMIN_API_TOKEN: z.string().min(32, "Must be at least 32 characters").optional(),
  /** Key for hashing reporter IPs (HMAC), so abuse reports never store raw IPs. */
  IP_HASH_SECRET: z.string().min(16).default("development-only-ip-hash-secret"),
  /** Distinct reporters that auto-flag a link for review. */
  REPORTS_TO_FLAG: z.coerce.number().int().min(1).max(1_000).default(3),
  /** How often the reputation re-scan job runs. 0 disables it. */
  RESCAN_INTERVAL_MS: z.coerce.number().int().min(0).max(86_400_000).default(900_000),
});

export type ServerConfig = z.infer<typeof envSchema>;

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/**
 * Parses and validates environment variables. Throws a ConfigError listing
 * every problem at once (names and reasons only, never the secret values).
 */
export function parseEnv(env: NodeJS.ProcessEnv): ServerConfig {
  // Treat empty strings ("PORT=") as unset so defaults apply.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));

  const result = envSchema.safeParse(cleaned);
  const problems = result.success
    ? []
    : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);

  const nodeEnv = result.success ? result.data.NODE_ENV : cleaned.NODE_ENV;
  if (nodeEnv === "production") {
    for (const key of REQUIRED_IN_PRODUCTION) {
      if (cleaned[key] === undefined) problems.push(`${key}: Required in production`);
    }
  }

  if (problems.length > 0 || !result.success) {
    throw new ConfigError(problems);
  }
  return result.data;
}
