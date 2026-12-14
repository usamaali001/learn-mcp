import { env } from "cloudflare:workers";
import { Client, type QueryResultRow, types } from "pg";
import type { TenantContext } from "../tenant/context";

/**
 * The only way the Worker reaches Neon: forTenant(). Every tool goes through it, so these rules hold for
 * all of them:
 *
 * - THE RIGHT DATABASE. hyperdriveFor() below picks the shared database or the company's own dedicated
 *   database from the tenant context (step 7). The tool's code is the same either way.
 *
 * - THE COMPANY IS SET FIRST. Each call opens one transaction and, before any tool query runs, sets
 *   app.tenant_id to the company from the VERIFIED token (identity.orgId) with
 *   set_config('app.tenant_id', $1, true). Row-level security (migration 0007) then lets the
 *   transaction see and write only that company's rows. The company is a query parameter, never part
 *   of the SQL text, and never comes from the model.
 * - `true` in set_config means "for this transaction only", like SET LOCAL. Hyperdrive pools in
 *   transaction mode: the next transaction on the same server connection may belong to another
 *   company, so a setting that outlived COMMIT would hand it this company's rows.
 * - The Worker reaches Neon only through HYPERDRIVE, a Cloudflare binding that keeps a pool of warm
 *   connections close to the database. Opening a "connection" to Hyperdrive is quick, so we open a NEW
 *   client for each call and close it at the end: nothing is kept in the Worker's memory between
 *   requests (book lesson 17.4). Hyperdrive's query cache is off (see NOTES.md).
 * - It connects as stockroom_app (migration 0006), a role that can read and write business rows but
 *   can't change the schema or skip row-level security. The Worker holds no Neon address or password:
 *   Hyperdrive's config holds them.
 * - Read tools run inside BEGIN READ ONLY, so Postgres refuses any write, even if a bug sneaks one into
 *   a read tool. Only { write: true } (create_order) opens a transaction that may write. Either way it
 *   is ONE transaction: if anything fails, ROLLBACK undoes every row already written.
 * - A statement timeout, so one slow query can't hold a request (and a Neon compute) for long.
 * - An error listener on the Client. Without it, a connection that drops while idle raises an 'error'
 *   event nobody handles, which crashes the request instead of giving a message we can log.
 *
 * Locally, `npm run dev` points the same binding at your step-07-dev branch through
 * CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env, and the tests point it at their
 * own temporary branch (vitest.config.ts).
 */

/** What a tool gets: run a fixed, parameterized query and get its rows back. Nothing else. */
export interface Db {
  query<Row extends QueryResultRow>(text: string, values?: unknown[]): Promise<Row[]>;
}

/** What forTenant needs from the tenant context: the company, and which database it lives in. */
export type TenantRoute = Pick<TenantContext, "orgId" | "databaseBinding">;

/**
 * THE TENANT ROUTER: the one place that turns a tenant context into a database connection.
 *
 * - Shared-tier companies use HYPERDRIVE, the shared database, where row-level security keeps the
 *   companies apart.
 * - A dedicated-tier company uses its own binding, HYPERDRIVE_<NAME>, a Hyperdrive config pointing at its
 *   own Neon database. Row-level security is on there too (the same migrations), as a second wall.
 *
 * The binding name comes from the D1 `tenant` table, never from tool input, and it must name a Hyperdrive
 * binding this Worker really has. Anything else fails closed: a misconfigured company gets an error,
 * never another company's database.
 */
export function hyperdriveFor(route: TenantRoute): Hyperdrive {
  const name = route.databaseBinding;
  if (name !== "HYPERDRIVE" && !/^HYPERDRIVE_[A-Z0-9_]+$/.test(name)) throw new Error("Unknown tenant database binding.");
  const binding = (env as unknown as Record<string, unknown>)[name];
  // A Hyperdrive binding is an object with a connectionString. Anything else is a misconfiguration.
  if (typeof binding !== "object" || binding === null || typeof (binding as Hyperdrive).connectionString !== "string") {
    throw new Error(`The tenant database binding ${name} is not configured on this Worker.`);
  }
  return binding as Hyperdrive;
}

const STATEMENT_TIMEOUT = "5s";
const CONNECT_TIMEOUT_MS = 10_000;

// A Postgres `date` is a calendar day with no time zone. pg would turn it into a JavaScript Date at
// midnight, which can shift it by a day when printed. Tools get it as Postgres sends it: "2026-07-01".
// (Set per connection, not on the shared `types` object, so nothing global changes.)
const DATE_OID = 1082;
const DATES_AS_TEXT = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    oid === DATE_OID ? (value: string) => value : types.getTypeParser(oid, format)) as typeof types.getTypeParser,
};

export async function forTenant<T>(
  ctx: TenantRoute,
  work: (db: Db) => Promise<T>,
  options: { write?: boolean } = {},
): Promise<T> {
  // An empty company would make every policy compare org_id with '' and see nothing, which would look
  // like "no data" instead of the bug it is. Refuse it loudly.
  if (!ctx.orgId) throw new Error("forTenant needs the signed-in company");

  const client = new Client({
    connectionString: hyperdriveFor(ctx).connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    types: DATES_AS_TEXT,
  });
  // Once we close the connection ourselves, the Workers socket reports "This socket has been closed"
  // as an error. That one is expected, so only errors before then are logged.
  let closing = false;
  client.on("error", (error) => {
    if (!closing) console.error("[db] connection error", safeErrorFields(error));
  });

  await client.connect();
  try {
    await client.query(options.write ? "BEGIN" : "BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
    const result = await work({
      // `values` are sent separately from the SQL text, so a quote or a semicolon in a value is data,
      // never part of the query.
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
    await client.end().catch((error: unknown) => console.error("[db] closing the connection failed", safeErrorFields(error)));
  }
}

/**
 * What may go into a log about a database error: the kind of error and where, never the data.
 *
 * A Postgres error carries `detail` ("Key (org_id, email)=(org_123, ali@example.com) already exists",
 * "Failing row contains (...)"), `where` and sometimes values in `message` ("invalid input syntax for
 * type integer: \"abc\""). Those are a company's rows, and a log is read by people and tools that
 * should never see them (book lesson 19.10). So we keep only the error code, which constraint, table or
 * column was involved, and Postgres's source routine: enough to find the bug, nothing about the row.
 */
export function safeErrorFields(error: unknown): Record<string, string | undefined> {
  if (typeof error !== "object" || error === null) return { kind: typeof error };
  const e = error as Record<string, unknown>;
  const text = (key: string) => (typeof e[key] === "string" ? (e[key] as string) : undefined);
  const isPostgresError = typeof e["code"] === "string" && typeof e["severity"] === "string";
  return {
    name: text("name"),
    code: text("code"),
    constraint: text("constraint"),
    table: text("table"),
    column: text("column"),
    routine: text("routine"),
    // Not from Postgres (a dropped connection, a timeout): those messages hold no rows.
    message: isPostgresError ? undefined : text("message"),
  };
}
