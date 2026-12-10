import { readFileSync } from "node:fs";
import dotenv from "dotenv";
import { describe, expect, it } from "vitest";
import { ConfigError, parseEnv } from "../../src/config/env.js";

const parseError = (env: NodeJS.ProcessEnv): ConfigError => {
  try {
    parseEnv(env);
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("expected parseEnv to throw");
};

describe("parseEnv", () => {
  it("applies development defaults when nothing is set", () => {
    expect(parseEnv({})).toEqual({
      NODE_ENV: "development",
      PORT: 3001,
      MONGO_URI: "mongodb://localhost:27017/url-shortner",
      REDIS_HOST: "localhost",
      REDIS_PORT: 6379,
      REDIS_USERNAME: "default",
      REDIS_PASSWORD: undefined,
      REDIS_COUNTER_KEY: "counter",
      SHORT_CODE_SECRET: "development-only-short-code-secret",
      ID_BLOCK_SIZE: 100,
      BASE_URL: "http://localhost:3001",
      SHUTDOWN_TIMEOUT_MS: 10_000,
      SHUTDOWN_DELAY_MS: 0,
      TRUST_PROXY: 0,
      CORS_ORIGINS: [],
      RATE_LIMIT_CREATE_PER_MINUTE: 10,
      RATE_LIMIT_API_PER_MINUTE: 120,
      RATE_LIMIT_REDIRECT_PER_MINUTE: 300,
      RATE_LIMIT_USER_CREATE_PER_MINUTE: 60,
      RATE_LIMIT_USER_API_PER_MINUTE: 600,
      DAILY_LINK_QUOTA: 1000,
      ANONYMOUS_LINKS: true,
      CLICK_WORKER_ENABLED: true,
      CLICK_BATCH_SIZE: 500,
      CLICK_STREAM_MAX_LENGTH: 1_000_000,
      GEO_COUNTRY_HEADER: undefined,
      LOG_LEVEL: "http",
      LOG_FILES: false,
      METRICS_TOKEN: undefined,
      API_DOCS_ENABLED: true,
      SAFE_BROWSING_API_KEY: undefined,
      ADMIN_API_TOKEN: undefined,
      IP_HASH_SECRET: "development-only-ip-hash-secret",
      REPORTS_TO_FLAG: 3,
      RESCAN_INTERVAL_MS: 900_000,
    });
  });

  it("no longer defaults REDIS_PASSWORD to a hard-coded value (regression)", () => {
    expect(parseEnv({}).REDIS_PASSWORD).toBeUndefined();
  });

  it("coerces numbers and accepts mongodb+srv URIs", () => {
    const config = parseEnv({
      PORT: "8080",
      REDIS_PORT: "6380",
      MONGO_URI: "mongodb+srv://cluster0.example.net/db",
    });
    expect(config.PORT).toBe(8080);
    expect(config.REDIS_PORT).toBe(6380);
    expect(config.MONGO_URI).toBe("mongodb+srv://cluster0.example.net/db");
  });

  it("strips trailing slashes from BASE_URL so links never get a double slash", () => {
    expect(parseEnv({ BASE_URL: "https://sho.rt//" }).BASE_URL).toBe("https://sho.rt");
  });

  it("parses ANONYMOUS_LINKS as a strict boolean", () => {
    expect(parseEnv({ ANONYMOUS_LINKS: "false" }).ANONYMOUS_LINKS).toBe(false);
    expect(parseEnv({ ANONYMOUS_LINKS: "true" }).ANONYMOUS_LINKS).toBe(true);
    // "0"/"no" are rejected rather than guessed, so a typo can't silently open the API.
    expect(() => parseEnv({ ANONYMOUS_LINKS: "no" })).toThrow(/ANONYMOUS_LINKS/);
  });

  it("lowercases GEO_COUNTRY_HEADER and rejects non-header values", () => {
    expect(parseEnv({ GEO_COUNTRY_HEADER: "CF-IPCountry" }).GEO_COUNTRY_HEADER).toBe(
      "cf-ipcountry",
    );
    expect(() => parseEnv({ GEO_COUNTRY_HEADER: "x: y" })).toThrow(/GEO_COUNTRY_HEADER/);
  });

  it(".env.example lists every variable and passes validation as is", () => {
    const example = dotenv.parse(readFileSync(".env.example", "utf8"));
    expect(Object.keys(example)).toEqual(expect.arrayContaining(Object.keys(parseEnv({}))));
    expect(() => parseEnv(example)).not.toThrow();
  });

  it("treats empty strings as unset", () => {
    expect(parseEnv({ PORT: "", BASE_URL: "" }).PORT).toBe(3001);
  });

  it.each([
    ["PORT", { PORT: "abc" }],
    ["PORT", { PORT: "70000" }],
    ["MONGO_URI", { MONGO_URI: "postgres://localhost/db" }],
    ["BASE_URL", { BASE_URL: "ftp://sho.rt" }],
    ["NODE_ENV", { NODE_ENV: "staging" }],
    ["SHUTDOWN_TIMEOUT_MS", { SHUTDOWN_TIMEOUT_MS: "-1" }],
  ])("rejects an invalid %s", (key, env) => {
    expect(parseError(env).problems.some((p) => p.startsWith(`${key}:`))).toBe(true);
  });

  it("reports every problem at once", () => {
    const error = parseError({ PORT: "abc", MONGO_URI: "nope", BASE_URL: "nope" });
    expect(error.problems).toHaveLength(3);
    expect(error.message).toContain("Invalid environment configuration");
  });

  it("never echoes secret values in the error", () => {
    const error = parseError({ MONGO_URI: "postgres://admin:s3cret-pass@db/prod" });
    expect(error.message).not.toContain("s3cret-pass");
  });

  describe("in production", () => {
    it("requires every secret and the production URLs to be set explicitly", () => {
      const error = parseError({ NODE_ENV: "production" });
      expect(error.problems).toEqual([
        "MONGO_URI: Required in production",
        "REDIS_PASSWORD: Required in production",
        "BASE_URL: Required in production",
        "IP_HASH_SECRET: Required in production",
        "SHORT_CODE_SECRET: Required in production",
      ]);
    });

    it("accepts a complete production config", () => {
      const config = parseEnv({
        NODE_ENV: "production",
        MONGO_URI: "mongodb+srv://cluster0.example.net/prod",
        REDIS_PASSWORD: "secret",
        BASE_URL: "https://sho.rt",
        IP_HASH_SECRET: "a-long-random-production-secret",
        SHORT_CODE_SECRET: "another-long-random-production-secret",
      });
      expect(config.NODE_ENV).toBe("production");
    });
  });

  describe("security settings", () => {
    it("parses a comma-separated CORS allow-list", () => {
      expect(
        parseEnv({ CORS_ORIGINS: " https://app.example.com , http://localhost:5173 " })
          .CORS_ORIGINS,
      ).toEqual(["https://app.example.com", "http://localhost:5173"]);
    });

    it.each([
      ["wildcard", "*"],
      ["a path", "https://app.example.com/path"],
      ["a trailing slash", "https://app.example.com/"],
      ["no scheme", "app.example.com"],
    ])("rejects a CORS origin with %s", (_label, origin) => {
      expect(parseError({ CORS_ORIGINS: origin }).problems[0]).toMatch(/^CORS_ORIGINS/);
    });

    it("accepts a proxy hop count and rejects nonsense", () => {
      expect(parseEnv({ TRUST_PROXY: "1" }).TRUST_PROXY).toBe(1);
      expect(parseError({ TRUST_PROXY: "true" }).problems[0]).toMatch(/^TRUST_PROXY/);
    });

    it("requires a long admin token so it can't be brute-forced", () => {
      expect(parseError({ ADMIN_API_TOKEN: "short" }).problems[0]).toMatch(/^ADMIN_API_TOKEN/);
      expect(parseEnv({ ADMIN_API_TOKEN: "x".repeat(32) }).ADMIN_API_TOKEN).toHaveLength(32);
    });

    it("requires a long short-code secret and a sane id block size", () => {
      expect(parseError({ SHORT_CODE_SECRET: "short" }).problems[0]).toMatch(/^SHORT_CODE_SECRET/);
      expect(parseError({ ID_BLOCK_SIZE: "0" }).problems[0]).toMatch(/^ID_BLOCK_SIZE/);
      expect(parseEnv({ ID_BLOCK_SIZE: "1" }).ID_BLOCK_SIZE).toBe(1);
    });

    it("allows disabling the re-scan job with 0", () => {
      expect(parseEnv({ RESCAN_INTERVAL_MS: "0" }).RESCAN_INTERVAL_MS).toBe(0);
    });

    it("rejects a zero rate limit", () => {
      expect(parseError({ RATE_LIMIT_CREATE_PER_MINUTE: "0" }).problems[0]).toMatch(
        /^RATE_LIMIT_CREATE_PER_MINUTE/,
      );
    });
  });
});
