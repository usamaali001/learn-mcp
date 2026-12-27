import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";
import { ownerQuery } from "./helpers";

/**
 * The Worker's connection to Neon, tested against this run's own temporary branch (see
 * test/neon-test-branch.ts). Nothing here is mocked: these queries reach real Postgres.
 */
describe("the Worker's database connection", () => {
  it("connects to Neon from inside the Workers runtime with pg", async () => {
    const rows = await forTenant({ orgId: "test-company", databaseBinding: "HYPERDRIVE" }, (db) => db.query<{ version: string }>("SELECT version()"));
    expect(rows[0]?.version).toMatch(/^PostgreSQL/);
  });

  it("sends values as parameters, so a quote in a value is data, not SQL", async () => {
    const name = "O'Brien Traders'; DROP TABLE x; --";
    const rows = await forTenant({ orgId: "test-company", databaseBinding: "HYPERDRIVE" }, (db) => db.query<{ echoed: string }>("SELECT $1::text AS echoed", [name]));
    expect(rows[0]?.echoed).toBe(name);
  });

  it("is read-only: Postgres itself refuses a write", async () => {
    await expect(forTenant({ orgId: "test-company", databaseBinding: "HYPERDRIVE" }, (db) => db.query("CREATE TABLE should_not_exist (id int)"))).rejects.toThrow(
      /read-only transaction/,
    );
  });
});

describe("the migrations", () => {
  it("applied every file in db/migrations/ to a fresh branch, in order", () => {
    expect(env.TEST_MIGRATIONS_APPLIED).toEqual(env.TEST_MIGRATION_FILES);
  });

  it("recorded each one in schema_migrations, which is how a later run knows to skip it", async () => {
    const rows = await ownerQuery<{ filename: string }>("SELECT filename FROM public.schema_migrations ORDER BY filename");
    expect(rows.map((row) => row.filename)).toEqual(env.TEST_MIGRATION_FILES);
  });
});

// Other test files copy the demo data into their own test companies, so every query here names the
// company it is about. A query without org_id would count every company's rows.
const DEMO = "demo-stockroom";

describe("migration 0001: the flat sales spreadsheet", () => {
  it("loads a year of order lines for the demo company", async () => {
    const [sheet] = await ownerQuery<{ rows: number; orders: number; customers: number; first: string; last: string }>(
      `SELECT count(*)::int AS rows, count(DISTINCT order_ref)::int AS orders,
              count(DISTINCT customer_email)::int AS customers,
              min(order_date) AS first, max(order_date) AS last
         FROM staging.flat_sales WHERE org_id = $1`,
      [DEMO],
    );
    expect(sheet).toEqual({ rows: 336, orders: 150, customers: 13, first: "2025-12-02", last: "2026-11-30" });
  });

  it("keeps the mistakes the normal-form lessons fix", async () => {
    const twoCities = await ownerQuery<{ customer_name: string }>(
      `SELECT customer_name FROM staging.flat_sales WHERE org_id = $1
        GROUP BY customer_name HAVING count(DISTINCT customer_city) > 1`,
      [DEMO],
    );
    expect(twoCities.map((row) => row.customer_name)).toEqual(["Karachi Foods"]);

    const twoCategories = await ownerQuery<{ product_name: string }>(
      `SELECT product_name FROM staging.flat_sales WHERE org_id = $1
        GROUP BY product_name HAVING count(DISTINCT category) > 1`,
      [DEMO],
    );
    expect(twoCategories.map((row) => row.product_name)).toEqual(["Cooking Oil 5L"]);

    const [cells] = await ownerQuery<{ several_products: number }>(
      `SELECT count(*)::int AS several_products FROM staging.flat_sales WHERE org_id = $1 AND product_name LIKE '%,%'`,
      [DEMO],
    );
    expect(cells?.several_products).toBe(6);
  });
});
