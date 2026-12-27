import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { ownerQuery } from "./helpers";

/**
 * The normal-form migrations (0002 to 0005), checked on this run's own temporary Neon branch.
 *
 * These are facts about the schema, including the 1NF and 2NF lesson tables that the Worker's role may
 * not read, so reads run as the owner (ownerQuery). The checks that try to WRITE (to prove a constraint
 * refuses a bad row) open their own connection and always roll back, so no test leaves anything
 * behind and the tests can't affect each other.
 */
const DEMO = "demo-stockroom";

/** Run `work` inside a transaction that is always rolled back, whatever happens. */
async function inRolledBackTransaction<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  client.on("error", () => {}); // a drop after the test has its answer is not a test failure
  await client.connect();
  try {
    await client.query("BEGIN");
    return await work(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

/** Expect Postgres to refuse one statement, and say which rule refused it. */
async function expectRefused(sql: string, values: unknown[], reason: RegExp): Promise<void> {
  await inRolledBackTransaction(async (client) => {
    await expect(client.query(sql, values)).rejects.toThrow(reason);
  });
}

async function one<Row extends Record<string, unknown>>(sql: string, values: unknown[] = []): Promise<Row> {
  const rows = await ownerQuery<Row>(sql, values);
  if (rows[0] === undefined) throw new Error(`no row from: ${sql}`);
  return rows[0];
}

describe("1NF: one value per cell", () => {
  it("splits the 6 cells that held two products, so 336 sheet rows become 342 order lines", async () => {
    const lines = await one<{ lines: number; units: number }>(
      `SELECT count(*)::int AS lines, sum(quantity)::int AS units FROM staging.sales_lines_1nf WHERE org_id = $1`,
      [DEMO],
    );
    expect(lines).toEqual({ lines: 342, units: 1826 });
  });
});

describe("2NF: every fact depends on the whole key", () => {
  it("moves order facts to orders and product facts to products", async () => {
    const counts = await one<{ orders: number; products: number; lines: number }>(
      `SELECT (SELECT count(*)::int FROM staging.orders_2nf WHERE org_id = $1)      AS orders,
              (SELECT count(*)::int FROM staging.products_2nf WHERE org_id = $1)    AS products,
              (SELECT count(*)::int FROM staging.order_lines_2nf WHERE org_id = $1) AS lines`,
      [DEMO],
    );
    expect(counts).toEqual({ orders: 150, products: 12, lines: 342 });
  });

  it("gives Cooking Oil 5L one category, the one most of its rows used", async () => {
    const oil = await one<{ category: string }>(
      `SELECT category FROM staging.products_2nf WHERE org_id = $1 AND product_name = 'Cooking Oil 5L'`,
      [DEMO],
    );
    expect(oil.category).toBe("Oil & Ghee");
  });
});

describe("3NF: every fact is stored once", () => {
  it("has one row per customer, category, product and order", async () => {
    const counts = await one<Record<string, number>>(
      `SELECT (SELECT count(*)::int FROM public.customers   WHERE org_id = $1) AS customers,
              (SELECT count(*)::int FROM public.categories  WHERE org_id = $1) AS categories,
              (SELECT count(*)::int FROM public.products    WHERE org_id = $1) AS products,
              (SELECT count(*)::int FROM public.orders      WHERE org_id = $1) AS orders,
              (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS order_items`,
      [DEMO],
    );
    // 7 categories and 13 products: Pantry and Honey 500g were added with no sales (the insert anomaly).
    expect(counts).toEqual({ customers: 13, categories: 7, products: 13, orders: 150, order_items: 342 });
  });

  it("fixes the update anomaly: Karachi Foods has one city, from its latest order", async () => {
    const karachi = await one<{ city: string }>(
      `SELECT city FROM public.customers WHERE org_id = $1 AND name = 'Karachi Foods'`,
      [DEMO],
    );
    expect(karachi.city).toBe("Hyderabad");
  });

  it("fixes the insert anomaly: Honey 500g is in the catalog with no orders", async () => {
    const honey = await one<{ list_price: string; times_sold: number }>(
      `SELECT p.list_price,
              (SELECT count(*)::int FROM public.order_items i
                WHERE i.org_id = p.org_id AND i.product_id = p.product_id) AS times_sold
         FROM public.products p WHERE p.org_id = $1 AND p.name = 'Honey 500g'`,
      [DEMO],
    );
    expect(honey).toEqual({ list_price: "950.00", times_sold: 0 });
  });

  it("keeps the price each line was sold at, a copy on purpose", async () => {
    const rows = await ownerQuery<{ list_price: string; sold_at: string; lines: number }>(
      `SELECT p.list_price, i.unit_price AS sold_at, count(*)::int AS lines
         FROM public.order_items i
         JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
        WHERE i.org_id = $1 AND p.name = 'Basmati Rice 5kg'
        GROUP BY p.list_price, i.unit_price ORDER BY i.unit_price`,
      [DEMO],
    );
    expect(rows).toEqual([
      { list_price: "1950.00", sold_at: "1850.00", lines: 11 },
      { list_price: "1950.00", sold_at: "1950.00", lines: 11 },
    ]);
  });

  it("loses no money on the way: 1NF and 3NF give the same revenue", async () => {
    const revenue = await one<{ from_1nf: string; from_3nf: string }>(
      `SELECT (SELECT sum(quantity * unit_price) FROM staging.sales_lines_1nf WHERE org_id = $1) AS from_1nf,
              (SELECT sum(quantity * unit_price) FROM public.order_items     WHERE org_id = $1) AS from_3nf`,
      [DEMO],
    );
    expect(revenue).toEqual({ from_1nf: "1730910.00", from_3nf: "1730910.00" });
  });
});

describe("constraints refuse bad rows", () => {
  it("refuses a quantity of zero or less (CHECK)", async () => {
    await expectRefused(
      `UPDATE public.order_items SET quantity = -1
        WHERE org_id = $1 AND order_id = (SELECT min(order_id) FROM public.orders WHERE org_id = $1)`,
      [DEMO],
      /order_items_quantity_check/,
    );
  });

  it("refuses a malformed email (CHECK)", async () => {
    await expectRefused(
      `INSERT INTO public.customers (org_id, name, email, city) VALUES ($1, 'New Shop', 'not-an-email', 'Lahore')`,
      [DEMO],
      /customers_email_check/,
    );
  });

  it("refuses a second customer with the same email in the same company (UNIQUE)", async () => {
    await expectRefused(
      `INSERT INTO public.customers (org_id, name, email, city)
       VALUES ($1, 'Karachi Foods (copy)', 'purchasing@karachi-foods.example', 'Karachi')`,
      [DEMO],
      /duplicate key value violates unique constraint "customers_org_id_email_key"/,
    );
  });

  it("refuses an order for a customer that doesn't exist (FOREIGN KEY)", async () => {
    await expectRefused(
      `INSERT INTO public.orders (org_id, order_ref, order_date, customer_id) VALUES ($1, 'SO-GHOST-1', '2026-12-01', 999999)`,
      [DEMO],
      /violates foreign key constraint/,
    );
  });
});

describe("the company is part of every key", () => {
  it("refuses an order that points at another company's customer, even by its real ID", async () => {
    await inRolledBackTransaction(async (client) => {
      await client.query("SELECT * FROM staging.copy_demo_company('demo-other-company')");
      const other = await client.query<{ customer_id: number }>(
        `SELECT customer_id FROM public.customers WHERE org_id = 'demo-other-company' AND name = 'Karachi Foods'`,
      );
      await expect(
        client.query(
          `INSERT INTO public.orders (org_id, order_ref, order_date, customer_id) VALUES ($1, 'SO-CROSS-1', '2026-12-01', $2)`,
          [DEMO, other.rows[0]?.customer_id],
        ),
      ).rejects.toThrow(/violates foreign key constraint/);
    });
  });
});

describe("staging.copy_demo_company (the seed)", () => {
  it("copies every table the first time and adds nothing the second time", async () => {
    await inRolledBackTransaction(async (client) => {
      const copy = "SELECT table_name, rows_added::int FROM staging.copy_demo_company('test-seed-company')";
      const first = await client.query<{ table_name: string; rows_added: number }>(copy);
      expect(first.rows).toEqual([
        { table_name: "staging.flat_sales", rows_added: 336 },
        { table_name: "categories", rows_added: 7 },
        { table_name: "customers", rows_added: 13 },
        { table_name: "products", rows_added: 13 },
        { table_name: "orders", rows_added: 150 },
        { table_name: "order_items", rows_added: 342 },
      ]);
      const second = await client.query<{ rows_added: number }>(copy);
      expect(second.rows.map((row) => row.rows_added)).toEqual([0, 0, 0, 0, 0, 0]);
    });
  });

  it("refuses to copy the demo company onto itself", async () => {
    await expectRefused(`SELECT * FROM staging.copy_demo_company($1)`, [DEMO], /needs a company ID other than/);
  });
});

describe("the delete anomaly is fixed", () => {
  it("cancelling a customer's only order removes its lines but keeps the customer", async () => {
    await inRolledBackTransaction(async (client) => {
      const customer = `SELECT customer_id FROM public.customers WHERE org_id = $1 AND name = 'Quetta General Store'`;
      const deleted = await client.query(
        `DELETE FROM public.orders WHERE org_id = $1 AND customer_id = (${customer}) RETURNING order_id`,
        [DEMO],
      );
      expect(deleted.rowCount).toBe(1);

      const left = await client.query<{ customers: number; lines: number }>(
        `SELECT (SELECT count(*)::int FROM public.customers WHERE org_id = $1 AND name = 'Quetta General Store') AS customers,
                (SELECT count(*)::int FROM public.order_items WHERE org_id = $1 AND order_id = $2) AS lines`,
        [DEMO, deleted.rows[0]?.order_id],
      );
      expect(left.rows[0]).toEqual({ customers: 1, lines: 0 });
    });
  });
});
