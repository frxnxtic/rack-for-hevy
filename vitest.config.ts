import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig({
  test: {
    projects: [
      {
        // Pure TS modules (src/core): plain Node, no Worker env.
        test: { name: "unit", include: ["test/unit/**/*.test.ts", "test/core/**/*.test.ts"], environment: "node" },
      },
      {
        // Worker integration: SELF.fetch, env.DB with migrations applied.
        plugins: [
          cloudflareTest(async () => {
            const migrations = await readD1Migrations("./migrations");
            return {
              main: "./src/index.ts",
              miniflare: {
                compatibilityDate: "2026-12-01",
                compatibilityFlags: ["nodejs_compat"],
                d1Databases: ["DB"],
                bindings: {
                  TEST_MIGRATIONS: migrations,
                  // Fake values for tests only; never real secrets.
                  HEVY_CLIENT_ID: "test-client-id",
                  HEVY_CLIENT_SECRET: "test-client-secret",
                  TOKEN_KEY: "nREDvLGTc272nauDU66YLju9byzbeRWuze9j7ffIEHA=",
                  SESSION_KEY: "d9Sg8BDK9NAWR0ht+lQzlEzFElkxET9hxvswWJJ+tPQ=",
                  APP_URL: "https://rack.test",
                },
                serviceBindings: {},
              },
            };
          }),
        ],
        test: {
          name: "worker",
          include: ["test/**/*.test.ts"],
          exclude: ["test/unit/**", "test/core/**"],
          setupFiles: ["./test/apply-migrations.ts"],
        },
      },
    ],
  },
});
