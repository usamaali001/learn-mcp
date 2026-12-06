// The test-only binding set in vitest.config.ts: the D1 migrations test/setup.ts applies.
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}
