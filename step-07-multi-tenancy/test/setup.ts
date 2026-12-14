import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Creates Better Auth's tables in the test D1 database before the tests run. It records what it has
// applied, so running it before every test file is safe.
await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
