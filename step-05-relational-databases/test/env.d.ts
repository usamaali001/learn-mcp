// The test-only bindings set in vitest.config.ts.
declare namespace Cloudflare {
  interface Env {
    /** The D1 migrations test/setup.ts applies. */
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    /** The Neon migrations test/neon-test-branch.ts applied to this run's branch. */
    TEST_MIGRATIONS_APPLIED: string[];
    /** Every file in db/migrations/, in order. */
    TEST_MIGRATION_FILES: string[];
  }
}
