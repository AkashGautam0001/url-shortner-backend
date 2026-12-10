import z from "zod";

/**
 * Values that have a safe local default in development but MUST be set
 * explicitly in production, so a missing variable can never silently
 * point production at localhost or an unauthenticated Redis.
 */
const REQUIRED_IN_PRODUCTION = ["MONGO_URI", "REDIS_PASSWORD", "BASE_URL"] as const;

const port = z.coerce.number().int().min(1).max(65_535);
const milliseconds = z.coerce.number().int().min(0).max(120_000);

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

  BASE_URL: z
    .url({ protocol: /^https?$/, message: "Must be an http(s) URL" })
    .default("http://localhost:3001")
    .transform((url) => url.replace(/\/+$/, "")),

  /** Max time to drain in-flight requests and close connections before forcing exit. */
  SHUTDOWN_TIMEOUT_MS: milliseconds.default(10_000),
  /** Time to keep serving after readiness turns 503, so load balancers stop routing first. */
  SHUTDOWN_DELAY_MS: milliseconds.default(0),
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
