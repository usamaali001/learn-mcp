import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime (workerd), using the same wrangler config as the real Worker.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // The D1 migrations, read here in Node.js and applied inside the Worker by test/setup.ts.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          // The tests set their own values rather than reading .dev.vars, so they run the same on every
          // machine and in CI. The secret only protects test data that is thrown away after each run.
          BETTER_AUTH_URL: "http://localhost:8787",
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-real-0123456789",
        },
      },
    })),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
  },
});
