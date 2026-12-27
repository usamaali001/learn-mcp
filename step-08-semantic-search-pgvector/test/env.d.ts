// The test-only bindings set in vitest.config.ts.
declare namespace Cloudflare {
  interface Env {
    /** The D1 migrations test/setup.ts applies. */
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    /** The Neon migrations test/neon-test-branch.ts applied to this run's branch. */
    TEST_MIGRATIONS_APPLIED: string[];
    /** Every file in db/migrations/, in order. */
    TEST_MIGRATION_FILES: string[];
    /**
     * The OWNER's address for this run's branch. Only tests use it, to set up data and to try what the
     * connector role may not do. The Worker itself only has HYPERDRIVE (the connector role).
     */
    TEST_OWNER_DATABASE_URL: string;
    /** The OWNER's address for the dedicated enterprise database on the same branch (step 7). */
    TEST_OWNER_ENTERPRISE_DATABASE_URL: string;
  }
}
