import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { forTenant, safeErrorFields } from "../src/db/client";

/**
 * The two database roles (migration 0006), checked on this run's own Neon branch.
 *
 * The connector role (stockroom_app) is what the Worker uses, through the HYPERDRIVE binding. If it
 * could skip row-level security or change the schema, every other safeguard in this step would be
 * worth nothing, so these checks read the facts straight from Postgres's catalog.
 */
const CONNECTOR = "stockroom_app";
const BUSINESS_TABLES = ["public.customers", "public.categories", "public.products", "public.orders", "public.order_items",
  "public.policy_documents", "public.policy_passages"];

/** Opens one connection, runs `work`, and always rolls back and closes. */
async function connectedAs<T>(connectionString: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    return await work(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}
const asOwner = <T>(work: (client: Client) => Promise<T>) => connectedAs(env.TEST_OWNER_DATABASE_URL, work);
const asConnector = <T>(work: (client: Client) => Promise<T>) => connectedAs(env.HYPERDRIVE.connectionString, work);

describe("the Worker's database role", () => {
  it("is stockroom_app, through the HYPERDRIVE binding", async () => {
    const [row] = await forTenant({ orgId: "test-company", databaseBinding: "HYPERDRIVE" }, (db) => db.query<{ user: string }>("SELECT current_user AS user"));
    expect(row?.user).toBe(CONNECTOR);
  });

  it("can't bypass row-level security, and isn't in neon_superuser (rolbypassrls must be false)", async () => {
    const role = await asOwner(async (client) => {
      const result = await client.query<{
        rolbypassrls: boolean;
        rolsuper: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
        in_neon_superuser: boolean;
      }>(
        `SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb,
                EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neon_superuser')
                  AND pg_has_role($1, 'neon_superuser', 'member') AS in_neon_superuser
           FROM pg_roles WHERE rolname = $1`,
        [CONNECTOR],
      );
      return result.rows[0];
    });
    expect(role).toEqual({
      rolbypassrls: false,
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      in_neon_superuser: false,
    });
  });

  it("can read and write business rows", async () => {
    const rights = await asOwner(async (client) => {
      const result = await client.query<{ table_name: string; rights: string }>(
        `SELECT t AS table_name,
                concat_ws(',',
                  CASE WHEN has_table_privilege($1, t, 'SELECT') THEN 'select' END,
                  CASE WHEN has_table_privilege($1, t, 'INSERT') THEN 'insert' END,
                  CASE WHEN has_table_privilege($1, t, 'UPDATE') THEN 'update' END,
                  CASE WHEN has_table_privilege($1, t, 'DELETE') THEN 'delete' END) AS rights
           FROM unnest($2::text[]) AS t`,
        [CONNECTOR, BUSINESS_TABLES],
      );
      return result.rows;
    });
    expect(rights.map((row) => row.rights)).toEqual(BUSINESS_TABLES.map(() => "select,insert,update,delete"));
  });

  it("can't change the schema", async () => {
    await asConnector(async (client) => {
      await expect(client.query("CREATE TABLE public.not_allowed (id int)")).rejects.toThrow(/permission denied for schema public/);
    });
    await asConnector(async (client) => {
      await expect(client.query("ALTER TABLE public.orders ADD COLUMN note text")).rejects.toThrow(/must be owner/);
    });
    await asConnector(async (client) => {
      await expect(client.query("DROP TABLE public.order_items")).rejects.toThrow(/must be owner/);
    });
  });

  it("can't reach what it doesn't need: the migration log, the 1NF and 2NF tables, the seed function", async () => {
    for (const sql of [
      "SELECT 1 FROM public.schema_migrations",
      "SELECT 1 FROM staging.sales_lines_1nf",
      "SELECT 1 FROM staging.orders_2nf",
      "SELECT * FROM staging.copy_demo_company('someone-else')",
    ]) {
      await asConnector(async (client) => {
        await expect(client.query(sql), sql).rejects.toThrow(/permission denied/);
      });
    }
  });
});

describe("no role may TRUNCATE business data (row-level security doesn't apply to TRUNCATE)", () => {
  it.each([
    ["the connector role", CONNECTOR],
    ["the owner role", "current_user"],
  ])("%s has no TRUNCATE right on any business table", async (_label, role) => {
    const truncatable = await asOwner(async (client) => {
      const who = role === "current_user" ? (await client.query<{ u: string }>("SELECT current_user AS u")).rows[0]?.u : role;
      const result = await client.query<{ t: string }>(
        `SELECT t FROM unnest($2::text[]) AS t WHERE has_table_privilege($1, t, 'TRUNCATE')`,
        [who, [...BUSINESS_TABLES, "staging.flat_sales"]],
      );
      return result.rows.map((row) => row.t);
    });
    expect(truncatable).toEqual([]);
  });

  it("refuses a TRUNCATE from the connector", async () => {
    await asConnector(async (client) => {
      await expect(client.query("TRUNCATE public.order_items")).rejects.toThrow(/permission denied/);
    });
  });
});

describe("row-level security is on every table that holds company rows (migration 0007)", () => {
  it("is enabled and forced, with one policy for every role, on each table with an org_id column", async () => {
    const tables = await asOwner(async (client) => {
      const result = await client.query<{ table_name: string; enabled: boolean; forced: boolean; policies: string[] }>(
        `SELECT format('%I.%I', n.nspname, c.relname) AS table_name,
                c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                coalesce(array_agg(format('%s|%s|%s|%s', p.polname, p.polroles = '{0}',
                                          pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)))
                           FILTER (WHERE p.oid IS NOT NULL), '{}') AS policies
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
           LEFT JOIN pg_policy p ON p.polrelid = c.oid
          WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p')
          GROUP BY n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity
          ORDER BY 1`,
      );
      return result.rows;
    });
    expect(tables.length).toBe(13); // step 8 added policy_documents and policy_passages
    const rule = "(org_id = current_setting('app.tenant_id'::text, true))";
    for (const table of tables) {
      expect(table, table.table_name).toMatchObject({ enabled: true, forced: true });
      // name | applies to PUBLIC (every role) | USING | WITH CHECK
      expect(table.policies, table.table_name).toEqual([`tenant_isolation|t|${rule}|${rule}`]);
    }
  });
});

describe("the connector can't reach anything that skips row-level security (lesson 19.10)", () => {
  it("can't run a SECURITY DEFINER function (it would run as its owner, who bypasses the policies)", async () => {
    const functions = await asOwner(async (client) => {
      const result = await client.query<{ fn: string }>(
        `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.prosecdef AND n.nspname IN ('public', 'staging') AND has_function_privilege($1, p.oid, 'EXECUTE')`,
        [CONNECTOR],
      );
      return result.rows;
    });
    expect(functions).toEqual([]);
  });

  it("can't read a view that runs as its owner (no security_invoker), or any materialized view", async () => {
    const relations = await asOwner(async (client) => {
      const result = await client.query<{ relation: string; kind: string }>(
        `SELECT c.oid::regclass::text AS relation, c.relkind::text AS kind
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname IN ('public', 'staging')
            AND has_table_privilege($1, c.oid, 'SELECT')
            AND (c.relkind = 'm'
                 OR (c.relkind = 'v' AND NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false)))`,
        [CONNECTOR],
      );
      return result.rows;
    });
    expect(relations).toEqual([]);
  });
});

describe("rows stay out of logs (lesson 19.10)", () => {
  it("gets no row values in a constraint error's detail, because row-level security is on", async () => {
    const email = "private-buyer@example.com";
    const error = await forTenant(
      { orgId: "test-company", databaseBinding: "HYPERDRIVE" },
      async (db) => {
        await db.query("INSERT INTO public.customers (org_id, name, email, city) VALUES ('test-company', 'A', $1, 'X')", [email]);
        await db.query("INSERT INTO public.customers (org_id, name, email, city) VALUES ('test-company', 'B', $1, 'Y')", [email]);
      },
      { write: true },
    ).catch((e: unknown) => e);
    // Without row-level security Postgres would add "Key (org_id, email)=(test-company, private-buyer@...)
    // already exists". With it, Postgres leaves the values out for a role the policies apply to.
    expect(error).toMatchObject({ code: "23505", constraint: "customers_org_id_email_key" });
    expect(JSON.stringify(error)).not.toContain(email);
  });

  it("logs a database error's kind, never a value Postgres quotes in its message", async () => {
    const secret = "4111-private-value";
    const error = await forTenant({ orgId: "test-company", databaseBinding: "HYPERDRIVE" }, (db) => db.query("SELECT $1::int", [secret])).catch((e: unknown) => e);
    // The raw message quotes the value ("invalid input syntax for type integer: ...") ...
    expect((error as Error).message).toContain(secret);
    // ... and what we log doesn't.
    const logged = safeErrorFields(error);
    expect(logged).toMatchObject({ code: "22P02" });
    expect(JSON.stringify(logged)).not.toContain(secret);
  });
});
