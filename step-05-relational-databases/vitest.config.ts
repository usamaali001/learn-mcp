import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime (workerd), using the same wrangler config as the real Worker.
export default defineConfig({
  plugins: [
    // `inject` reads what test/neon-test-branch.ts provided, once it has created the run's Neon branch.
    cloudflareTest(async ({ inject }) => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // The D1 migrations, read here in Node.js and applied inside the Worker by test/setup.ts.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          // The tests set their own values rather than reading .dev.vars, so they run the same on every
          // machine and in CI. The secret only protects test data that is thrown away after each run.
          BETTER_AUTH_URL: "http://localhost:8787",
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-real-0123456789",
          // This run's own temporary Neon branch, never your dev or production branch.
          DATABASE_URL: inject("databaseUrl"),
          TEST_MIGRATIONS_APPLIED: inject("migrationsApplied"),
          TEST_MIGRATION_FILES: inject("migrationFiles"),
        },
      },
    })),
  ],
  test: {
    // Creates the temporary Neon branch before the run and deletes it after (Node.js side).
    globalSetup: ["./test/neon-test-branch.ts"],
    // Runs inside the Worker before each test file (applies the D1 sign-in tables).
    setupFiles: ["./test/setup.ts"],
    // A Neon compute that has scaled to zero takes a moment to wake on the first query.
    testTimeout: 30_000,
  },
});
