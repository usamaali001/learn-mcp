import { env } from "cloudflare:workers";
import { Client, type QueryResultRow, types } from "pg";

/**
 * The only way the Worker reaches Neon. Every tool goes through readOnly(), so these rules hold for all
 * of them:
 *
 * - A NEW connection for each call, closed at the end. Nothing is kept in the Worker's memory between
 *   requests (book lesson 17.4): one isolate serves many people, and a connection opened for one
 *   request must not be reused by another. Step 6 puts Hyperdrive in front of Neon, which keeps warm
 *   connections for us; only the connection string below changes then.
 * - Every query runs inside BEGIN READ ONLY, so Postgres itself refuses any INSERT, UPDATE, DELETE or
 *   DDL, even if a bug sneaks one into a tool. The tools in this step only read.
 * - A statement timeout, so one slow query can't hold a request (and a Neon compute) for long.
 * - An error listener on the Client. Without it, a connection that drops while idle raises an
 *   'error' event nobody handles, which crashes the request with an unhandled error instead of a
 *   message we can log.
 *
 * The connection string is the DATABASE_URL secret (`wrangler secret put DATABASE_URL`, and .dev.vars
 * for local runs). It never appears in the code or in git.
 */

/** What a tool gets: run a fixed, parameterized query and get its rows back. Nothing else. */
export interface ReadOnlyDb {
  query<Row extends QueryResultRow>(text: string, values?: unknown[]): Promise<Row[]>;
}

const STATEMENT_TIMEOUT = "5s";

// A Postgres `date` is a calendar day with no time zone. pg would turn it into a JavaScript Date at
// midnight, which can shift it by a day when printed. Tools get it as Postgres sends it: "2026-07-01".
// (Set per connection, not on the shared `types` object, so nothing global changes.)
const DATE_OID = 1082;
const DATES_AS_TEXT = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    oid === DATE_OID ? (value: string) => value : types.getTypeParser(oid, format)) as typeof types.getTypeParser,
};
const CONNECT_TIMEOUT_MS = 10_000;

export async function readOnly<T>(work: (db: ReadOnlyDb) => Promise<T>): Promise<T> {
  const connectionString = env.DATABASE_URL;
  if (!connectionString || connectionString.includes("REPLACE_ME")) {
    throw new Error("DATABASE_URL is not set. Put the Neon connection string in .dev.vars (local) or a Wrangler secret.");
  }

  const client = new Client({ connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS, types: DATES_AS_TEXT });
  // Once we close the connection ourselves, the Workers socket reports "This socket has been closed"
  // as an error. That one is expected, so only errors before then are logged.
  let closing = false;
  client.on("error", (error) => {
    if (!closing) console.error("[db] connection error", error);
  });

  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    // SET LOCAL lasts until the end of this transaction only, so it can't leak to another request
    // that later shares the same pooled server connection.
    await client.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
    const result = await work({
      // `values` are sent separately from the SQL text, so a quote or a semicolon in a value is data,
      // never part of the query (practice question 5).
      query: async <Row extends QueryResultRow>(text: string, values: unknown[] = []) =>
        (await client.query<Row>(text, values)).rows,
    });
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    closing = true;
    await client.end().catch((error: unknown) => console.error("[db] closing the connection failed", error));
  }
}
