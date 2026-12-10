import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Applied before any module loads: silences the logger and pins
    // BASE_URL so validator tests are independent of a local .env.
    env: {
      NODE_ENV: "test",
      BASE_URL: "https://sho.rt",
    },
    restoreMocks: true,
    // Vitest 5's on-disk module cache intermittently serves a stale module
    // after files are rewritten in bulk (git stash/checkout, formatters),
    // failing every suite with "Cannot read properties of undefined
    // (reading 'config')". Transforms are fast here, so correctness wins.
    fsModuleCache: false,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["test/unit/**/*.test.ts", "test/http/**/*.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["test/integration/**/*.test.ts"],
          globalSetup: ["test/integration/global-setup.ts"],
          setupFiles: ["test/integration/setup-env.ts"],
          testTimeout: 20_000,
          hookTimeout: 180_000,
        },
      },
    ],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/server.ts"],
      reporter: ["text", "html", "lcov"],
    },
  },
});
