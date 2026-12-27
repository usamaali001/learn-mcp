/**
 * Runs a demo file of SQL statements against your dev branch and prints each result, then UNDOES
 * everything. Use it to try queries, and even UPDATE, INSERT or DELETE, without changing any data.
 *
 *   npm run db:demo -- db/demos/flat-sales-anomalies.sql
 *
 * How it stays harmless: the whole file runs inside one transaction that always ends in ROLLBACK, so
 * nothing it does is ever saved. Each statement also gets a SAVEPOINT, so one statement that fails
 * (which some demos do on purpose) is reported and the rest still run.
 *
 * In the file, end each statement with a semicolon at the end of a line. The comment lines (--) just
 * above a statement are printed as its title, so write there what you expect to see.
 */
import { readFileSync } from "node:fs";
import pg from "pg";

const MAX_ROWS_SHOWN = 40;

// A Postgres `date` is a calendar day with no time zone. pg would turn it into a JavaScript Date at
// local midnight, which prints as the day before in UTC. Keep it as the text Postgres sent ("2026-07-01").
const DATE_OID = 1082;
const DATES_AS_TEXT = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    oid === DATE_OID ? (value: string) => value : pg.types.getTypeParser(oid, format)) as typeof pg.types.getTypeParser,
};

interface Step {
  title: string[];
  sql: string;
}

/** Splits the file into statements, each with the comment lines written above it. */
function parse(text: string): Step[] {
  const steps: Step[] = [];
  for (const chunk of text.replace(/\r\n/g, "\n").split(/;[ \t]*$/m)) {
    const lines = chunk.split("\n");
    const firstSql = lines.findIndex((line) => line.trim() !== "" && !line.trim().startsWith("--"));
    if (firstSql === -1) continue;
    // The title is the block of comment lines right above the statement (a file's opening comments,
    // separated by a blank line, are not part of it).
    const title: string[] = [];
    for (let i = firstSql - 1; i >= 0 && (lines[i] ?? "").trim().startsWith("--"); i -= 1) {
      title.unshift((lines[i] ?? "").trim().replace(/^--\s?/, ""));
    }
    const sql = lines.slice(firstSql).filter((line) => !line.trim().startsWith("--")).join("\n").trim();
    steps.push({ title, sql });
  }
  return steps;
}

async function main(): Promise<void> {
  const file = process.argv[2];
  const connectionString = process.env["DATABASE_URL"];
  if (!file) throw new Error("Name a demo file, for example: npm run db:demo -- db/demos/flat-sales-anomalies.sql");
  if (!connectionString || connectionString.includes("REPLACE_ME")) throw new Error("DATABASE_URL is not set: see env.owner.example (.env.owner.dev).");

  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 30_000, types: DATES_AS_TEXT });
  client.on("error", (error) => console.error("[demo] connection error", error));
  await client.connect();
  console.log(`Database: ${new URL(connectionString).hostname} (every change below is rolled back)\n`);

  try {
    await client.query("BEGIN");
    // The demos are about the demo company's spreadsheet. Row-level security (migration 0007) is
    // FORCEd, so say which company this transaction acts for, as the Worker does.
    await client.query("SELECT set_config('app.tenant_id', 'demo-stockroom', true)");
    for (const [index, step] of parse(readFileSync(file, "utf8")).entries()) {
      console.log(`=== ${index + 1}. ${step.title.join("\n    ")}`);
      console.log(step.sql.replace(/^/gm, "    "));
      await client.query("SAVEPOINT demo_step");
      try {
        const result = await client.query(step.sql);
        if (result.rows.length > 0) {
          console.table(result.rows.slice(0, MAX_ROWS_SHOWN));
          if (result.rows.length > MAX_ROWS_SHOWN) console.log(`    ... and ${result.rows.length - MAX_ROWS_SHOWN} more rows`);
        } else {
          console.log(`    -> ${result.command} ${result.rowCount ?? 0} row(s)`);
        }
        await client.query("RELEASE SAVEPOINT demo_step");
      } catch (error) {
        console.log(`    -> ERROR: ${error instanceof Error ? error.message : String(error)}`);
        await client.query("ROLLBACK TO SAVEPOINT demo_step");
      }
      console.log("");
    }
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.end().catch(() => undefined);
  }
  console.log("Rolled back: the database is exactly as it was before the demo.");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
