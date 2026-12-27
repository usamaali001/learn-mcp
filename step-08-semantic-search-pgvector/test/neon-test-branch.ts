/**
 * Vitest global setup: gives every test run its OWN, brand-new Neon database, and removes it at the end.
 * It runs in Node.js, once, before any test starts.
 *
 * 1. Creates a branch named test-run-<time> in your learn-mcp project, from the project's default
 *    branch (production), which we never touch, so the branch starts EMPTY.
 * 2. Sets the branch to expire after an hour. If a run crashes before step 5, Neon deletes it anyway.
 * 3. Applies every migration in db/migrations/ to it with the same runner as `npm run db:migrate`, so
 *    every run proves the migrations work on a fresh branch.
 * 4. Creates a second database on the branch, stockroom_enterprise, and migrates it too: the dedicated
 *    database of an enterprise-tier company (step 7). The tenancy tests prove each company's data
 *    lands only in its own database.
 * 5. Gives the connector role (stockroom_app, migration 0006) a random password on that branch, and
 *    hands its addresses to the tests (vitest.config.ts points the Worker's HYPERDRIVE and
 *    HYPERDRIVE_ENTERPRISE bindings at them), plus the owner's addresses for the tests' own setup, and
 *    the names of the migrations it applied.
 * 6. When the run ends, deletes the branch (and both databases with it).
 *
 * Why a real database and not a mock: a mock answers whatever we tell it to, so it can't catch a wrong
 * SQL statement, a missing constraint or a migration that fails. Only Postgres can.
 *
 * It needs NEON_API_KEY and NEON_PROJECT_ID in .env.test (see env.test.example). The key never leaves
 * this process: it is used for the Neon API calls below and is not passed to the tests.
 */
import { existsSync } from "node:fs";
import type { TestProject } from "vitest/node";
import { forDatabase, resetConnectorPassword } from "../scripts/connector-password";
import { readMigrations, runMigrations } from "../scripts/migrate";

const NEON_API = "https://console.neon.tech/api/v2";
const BRANCH_LIFETIME_MS = 60 * 60 * 1000;
// Neon's defaults for a new project: the database and the role that owns it.
const DATABASE = "neondb";
const ROLE = "neondb_owner";
// The dedicated database of the enterprise-tier company, on the same branch (see step 7's TENANCY.md).
const ENTERPRISE_DATABASE = "stockroom_enterprise";

declare module "vitest" {
  interface ProvidedContext {
    /** The temporary test branch's owner address (pooled), for test setup only. */
    ownerDatabaseUrl: string;
    /** The same branch as the connector role stockroom_app (direct host): the Worker's HYPERDRIVE. */
    connectorDatabaseUrl: string;
    /** The dedicated enterprise database on the same branch, as its owner, for test setup only. */
    ownerEnterpriseDatabaseUrl: string;
    /** The dedicated enterprise database as stockroom_app: the Worker's HYPERDRIVE_ENTERPRISE. */
    connectorEnterpriseDatabaseUrl: string;
    /** The migration files applied to it, in order. */
    migrationsApplied: string[];
    /** Every migration file in db/migrations/, in order. */
    migrationFiles: string[];
  }
}

function setting(name: string): string {
  const value = process.env[name];
  if (!value || value.includes("REPLACE_ME")) {
    throw new Error(
      `${name} is missing. The tests need their own temporary Neon branch: copy env.test.example to .env.test ` +
        "and fill in NEON_API_KEY and NEON_PROJECT_ID.",
    );
  }
  return value;
}

/** One call to the Neon API. The error message never includes the key. */
async function neon<T>(apiKey: string, method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${NEON_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    throw new Error(`Neon API ${method} ${path} failed: ${response.status} ${await response.text()}`);
  }
  return (await response.json()) as T;
}

/** Waits for Neon to finish creating the branch and its compute. */
async function waitForOperations(apiKey: string, projectId: string, operationIds: string[]): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (const id of operationIds) {
    for (;;) {
      const { operation } = await neon<{ operation: { status: string } }>(
        apiKey,
        "GET",
        `/projects/${projectId}/operations/${id}`,
      );
      if (operation.status === "finished") break;
      if (["failed", "error", "cancelled"].includes(operation.status)) {
        throw new Error(`Creating the test branch failed (operation ${id}: ${operation.status}).`);
      }
      if (Date.now() > deadline) throw new Error("Neon took more than a minute to create the test branch.");
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  if (existsSync(".env.test")) process.loadEnvFile(".env.test");
  const apiKey = setting("NEON_API_KEY");
  const projectId = setting("NEON_PROJECT_ID");

  const name = `test-run-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  const created = await neon<{ branch: { id: string }; operations: { id: string }[] }>(
    apiKey,
    "POST",
    `/projects/${projectId}/branches`,
    {
      // No parent_id: Neon branches from the project's default branch, which stays empty.
      branch: { name, expires_at: new Date(Date.now() + BRANCH_LIFETIME_MS).toISOString() },
      endpoints: [{ type: "read_write" }],
    },
  );
  const branchId = created.branch.id;
  console.log(`[test database] created Neon branch ${name} (${branchId})`);

  const removeBranch = async (): Promise<void> => {
    try {
      await neon(apiKey, "DELETE", `/projects/${projectId}/branches/${branchId}`);
      console.log(`[test database] deleted Neon branch ${name}`);
    } catch (error) {
      console.error(`[test database] could not delete ${name}; Neon will delete it within the hour.`, error);
    }
  };

  try {
    await waitForOperations(apiKey, projectId, created.operations.map((operation) => operation.id));
    const query = new URLSearchParams({ branch_id: branchId, database_name: DATABASE, role_name: ROLE, pooled: "true" });
    const { uri } = await neon<{ uri: string }>(apiKey, "GET", `/projects/${projectId}/connection_uri?${query}`);

    const report = await runMigrations(uri, { log: (line) => console.log(`[test database] ${line.trim()}`) });

    // The dedicated database: same branch, same owner, same migrations (so row-level security is on there too).
    const database = await neon<{ operations: { id: string }[] }>(
      apiKey,
      "POST",
      `/projects/${projectId}/branches/${branchId}/databases`,
      { database: { name: ENTERPRISE_DATABASE, owner_name: ROLE } },
    );
    await waitForOperations(apiKey, projectId, database.operations.map((operation) => operation.id));
    const enterpriseQuery = new URLSearchParams({ branch_id: branchId, database_name: ENTERPRISE_DATABASE, role_name: ROLE, pooled: "true" });
    const enterprise = await neon<{ uri: string }>(apiKey, "GET", `/projects/${projectId}/connection_uri?${enterpriseQuery}`);
    await runMigrations(enterprise.uri, { log: (line) => console.log(`[test database] ${ENTERPRISE_DATABASE}: ${line.trim()}`) });

    // A role belongs to the whole branch, so one password covers both databases.
    const connectorUrl = await resetConnectorPassword(uri);
    project.provide("ownerDatabaseUrl", uri);
    project.provide("connectorDatabaseUrl", connectorUrl);
    project.provide("ownerEnterpriseDatabaseUrl", enterprise.uri);
    project.provide("connectorEnterpriseDatabaseUrl", forDatabase(connectorUrl, enterprise.uri));
    project.provide("migrationsApplied", report.applied);
    project.provide("migrationFiles", readMigrations().map((file) => file.name));
  } catch (error) {
    await removeBranch();
    throw error;
  }

  return removeBranch;
}
