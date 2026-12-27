/**
 * The migration runner: applies the numbered SQL files in db/migrations/ to a Neon branch, once each,
 * in order, and records what it applied. It runs in Node.js on your computer (never in the Worker).
 *
 *   npm run db:migrate     apply every file not applied yet to EVERY tenant database of the branch in
 *                          .env.owner.dev (:prod for .env.owner.prod): the shared one and each dedicated one
 *   npm run db:status      list which files are applied and which are waiting, per database, and change nothing
 *
 * Every tenant database gets the same numbered files (step 7). A dedicated company's database must never
 * drift from the shared one, or a tool that works for shared-tier companies would break for it. The
 * databases come from the env file: DATABASE_URL (shared) and each DEDICATED_DATABASE_URL_<NAME>.
 *
 * The rules it enforces (book lesson 19.6):
 * 1. Files are named NNNN_what_it_does.sql and run in name order: 0001 before 0002.
 * 2. Each file runs once. The table public.schema_migrations records its name and a SHA-256
 *    fingerprint of its contents.
 * 3. Each file runs in its own transaction: all of it applies, or none of it does.
 * 4. A file that was applied and has since been EDITED stops the run. Change the schema with a new,
 *    higher-numbered file instead, so every database (dev, test, production) ends up the same.
 * 5. A lock (pg_advisory_xact_lock) means two runs at the same moment can't both apply a file.
 *
 * Tools such as node-pg-migrate, Flyway or dbmate do the same job with more features. This one is
 * short enough to read in full, which is the point in this step.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");

const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;
// Any fixed number works; every run of this script uses the same one, so they wait for each other.
const LOCK_KEY = 5_050_505;

interface MigrationFile {
  name: string;
  sql: string;
  sha256: string;
}

export interface MigrationReport {
  applied: string[];
  alreadyApplied: string[];
}

/** Reads db/migrations/, in order. Refuses a .sql file whose name doesn't follow the pattern. */
export function readMigrations(dir = MIGRATIONS_DIR): MigrationFile[] {
  const names = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const badNames = names.filter((name) => !FILE_NAME.test(name));
  if (badNames.length > 0) {
    throw new Error(`These files don't follow the NNNN_what_it_does.sql pattern: ${badNames.join(", ")}`);
  }
  return names.map((name) => {
    const sql = readFileSync(join(dir, name), "utf8");
    // Fingerprint with Unix line endings, so the same file checked out on Windows (CRLF) and on
    // Linux or macOS (LF) counts as unchanged.
    const sha256 = createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
    return { name, sql, sha256 };
  });
}

/** Opens a connection, with the error listener every Client needs (see src/db/client.ts). */
async function connect(connectionString: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 30_000 });
  client.on("error", (error) => console.error("[migrate] connection error", error));
  await client.connect();
  return client;
}

/** Runs `work` in one transaction that holds the migrations lock. */
async function inLockedTransaction<T>(client: pg.Client, work: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function appliedFingerprints(client: pg.Client): Promise<Map<string, string>> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      filename   text        PRIMARY KEY,
      sha256     text        NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
  const { rows } = await client.query<{ filename: string; sha256: string }>(
    "SELECT filename, sha256 FROM public.schema_migrations",
  );
  return new Map(rows.map((row) => [row.filename, row.sha256]));
}

/** Stops if a file that already ran has been edited since. */
function checkNothingEdited(files: MigrationFile[], applied: Map<string, string>): void {
  for (const file of files) {
    const recorded = applied.get(file.name);
    if (recorded && recorded !== file.sha256) {
      throw new Error(
        `${file.name} was already applied to this database, and it has been edited since. ` +
          "Undo the edit, and make the change in a new, higher-numbered migration instead.",
      );
    }
  }
}

/** Applies every migration not applied yet. Returns what it did. */
export async function runMigrations(
  connectionString: string,
  options: { dir?: string; log?: (line: string) => void } = {},
): Promise<MigrationReport> {
  const log = options.log ?? console.log;
  const files = readMigrations(options.dir);
  const client = await connect(connectionString);
  const report: MigrationReport = { applied: [], alreadyApplied: [] };
  try {
    const applied = await inLockedTransaction(client, () => appliedFingerprints(client));
    checkNothingEdited(files, applied);

    for (const file of files) {
      if (applied.has(file.name)) {
        report.alreadyApplied.push(file.name);
        continue;
      }
      await inLockedTransaction(client, async () => {
        // Another run may have applied it while we waited for the lock.
        const again = await client.query("SELECT 1 FROM public.schema_migrations WHERE filename = $1", [file.name]);
        if (again.rowCount) return;
        // The whole file is sent as one query, so it may hold several statements.
        await client.query(file.sql);
        await client.query("INSERT INTO public.schema_migrations (filename, sha256) VALUES ($1, $2)", [
          file.name,
          file.sha256,
        ]);
      });
      report.applied.push(file.name);
      log(`  applied  ${file.name}`);
    }
    return report;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Lists each migration as applied or waiting, without changing anything. */
export async function migrationStatus(connectionString: string, dir?: string): Promise<{ name: string; state: string }[]> {
  const files = readMigrations(dir);
  const client = await connect(connectionString);
  try {
    const exists = await client.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present");
    const applied = new Map<string, string>();
    if (exists.rows[0]?.present) {
      const { rows } = await client.query<{ filename: string; sha256: string }>(
        "SELECT filename, sha256 FROM public.schema_migrations",
      );
      for (const row of rows) applied.set(row.filename, row.sha256);
    }
    return files.map((file) => {
      const recorded = applied.get(file.name);
      const state = !recorded ? "waiting" : recorded === file.sha256 ? "applied" : "EDITED AFTER IT WAS APPLIED";
      return { name: file.name, state };
    });
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Shows where we're about to connect (host and database only, never the password). */
function describeTarget(connectionString: string): string {
  const url = new URL(connectionString);
  return `${url.hostname}${url.pathname}`;
}

/**
 * Every tenant database in the env file: the shared one first, then each dedicated one by name.
 * Exported so the seed script finds a dedicated company's database the same way.
 */
export function tenantDatabases(environment: NodeJS.ProcessEnv = process.env): { name: string; url: string }[] {
  const shared = environment["DATABASE_URL"];
  if (!shared || shared.includes("REPLACE_ME")) {
    throw new Error("DATABASE_URL is not set. Put the owner's address for the branch in .env.owner.dev or .env.owner.prod (see env.owner.example).");
  }
  const dedicated = Object.entries(environment)
    .filter(([key, value]) => key.startsWith("DEDICATED_DATABASE_URL_") && value && !value.includes("REPLACE_ME"))
    .map(([key, value]) => ({ name: key.slice("DEDICATED_DATABASE_URL_".length).toLowerCase(), url: value as string }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return [{ name: "shared", url: shared }, ...dedicated];
}

async function main(): Promise<void> {
  const databases = tenantDatabases();
  const statusOnly = process.argv.includes("--status");
  for (const database of databases) {
    console.log(`\n${database.name} database: ${describeTarget(database.url)}`);
    if (statusOnly) {
      const rows = await migrationStatus(database.url);
      if (rows.length === 0) console.log("  (no migrations in db/migrations/ yet)");
      for (const row of rows) console.log(`  ${row.state.padEnd(8)} ${row.name}`);
      continue;
    }
    // One database at a time: if one fails, the run stops there, so you never have a later database
    // migrated past an earlier one that failed.
    const report = await runMigrations(database.url);
    console.log(`Done: ${report.applied.length} applied now, ${report.alreadyApplied.length} already applied before.`);
  }
  if (!statusOnly) console.log(`\nAll ${databases.length} tenant database(s) are at the same migration.`);
}

// Run main() only when this file is started directly (npm run db:migrate), not when a test imports it.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
