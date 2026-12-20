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
                bindings: { TEST_MIGRATIONS: migrations },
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
