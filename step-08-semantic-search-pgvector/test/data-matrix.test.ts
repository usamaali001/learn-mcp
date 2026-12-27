import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { type TestUser, callToolAs, ownerQuery, samplePolicies, seedPolicies, seedUser } from "./helpers";

/**
 * The data matrix (book lesson 19.12): act as ONE company against EVERY table and EVERY tool, and check
 * both directions:
 * - it sees all of its own rows (so a query that lost its company sees nothing and fails here), and
 * - it can't see, change or create another company's rows.
 *
 * Alice's company (A) has the demo data. Carol's company (B) has the demo data plus a product, a
 * customer and an order only B has: if any of B's markers ever reaches Alice, the matrix fails.
 *
 * The table half connects as the Worker's own role (stockroom_app, through HYPERDRIVE), sets the company
 * exactly as forTenant() does, and always rolls back. The tool half calls every tool through the real
 * MCP handler.
 */
let alice: TestUser;
let carol: TestUser;
const B_MARKERS = ["Saffron Gold 1g (Company B only)", "buyer@company-b-only.example", "SO-B-ONLY", "B Only Buyer", "Crimson Falcon"];

const TABLES = ["public.customers", "public.categories", "public.products", "public.orders", "public.order_items", "staging.flat_sales",
  "public.policy_documents", "public.policy_passages"];

/** A row of company `$1` for each table the connector may write. Ids are made up: the policy must refuse first. */
const INSERT_FOR = {
  "public.categories": "INSERT INTO public.categories (org_id, name) VALUES ($1, 'Matrix category')",
  "public.customers": "INSERT INTO public.customers (org_id, name, email, city) VALUES ($1, 'Matrix', 'matrix@example.com', 'X')",
  "public.products": "INSERT INTO public.products (org_id, name, category_id, list_price) VALUES ($1, 'Matrix product', 1, 1)",
  "public.orders": "INSERT INTO public.orders (org_id, order_ref, order_date, customer_id) VALUES ($1, 'SO-MATRIX', '2026-01-01', 1)",
  "public.order_items": "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 1, 1, 1)",
  "public.policy_documents": "INSERT INTO public.policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'matrix', 'Matrix', 'x')",
  "public.policy_passages": `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
                             VALUES ($1, 'discounts', 999, 'Matrix', array_fill(0.5, ARRAY[1024])::vector, 'x')`,
} as const;
const WRITABLE = Object.keys(INSERT_FOR) as (keyof typeof INSERT_FOR)[];

/** As the connector, in one transaction that is always rolled back, acting for `orgId` (or for nobody). */
async function asConnectorFor<T>(orgId: string | null, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    if (orgId !== null) await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    return await work(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

/** Runs one statement in a savepoint, so a refusal doesn't end the transaction. Returns the error code. */
async function attempt(client: Client, sql: string, values: unknown[]): Promise<{ code: string | null; rows: number; message: string }> {
  await client.query("SAVEPOINT attempt");
  try {
    const result = await client.query(sql, values);
    await client.query("RELEASE SAVEPOINT attempt");
    return { code: null, rows: result.rowCount ?? 0, message: "" };
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    const e = error as { code?: string; message?: string };
    return { code: e.code ?? "unknown", rows: 0, message: e.message ?? "" };
  }
}

async function ownerCount(table: string, orgId: string): Promise<number> {
  const [row] = await ownerQuery<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
  return row?.n ?? -1;
}

async function withOwnerConnection(work: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    await work(client);
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  alice = await seedUser("member");
  carol = await seedUser("member");
  await withOwnerConnection(async (client) => {
    await client.query("SELECT * FROM staging.copy_demo_company($1)", [alice.orgId]);
    await client.query("SELECT * FROM staging.copy_demo_company($1)", [carol.orgId]);
    await client.query(
      `INSERT INTO public.products (org_id, name, category_id, list_price)
       SELECT $1, $2, min(category_id), 99999 FROM public.categories WHERE org_id = $1`,
      [carol.orgId, B_MARKERS[0]],
    );
    await client.query("INSERT INTO public.customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Multan')", [
      carol.orgId,
      B_MARKERS[3],
      B_MARKERS[1],
    ]);
    await client.query(
      `INSERT INTO public.orders (org_id, order_ref, order_date, customer_id)
       SELECT $1, $2, '2026-11-30', customer_id FROM public.customers WHERE org_id = $1 AND email = $3`,
      [carol.orgId, B_MARKERS[2], B_MARKERS[1]],
    );
    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, o.order_id, p.product_id, 100, 99999 FROM public.orders o, public.products p
        WHERE o.org_id = $1 AND o.order_ref = $2 AND p.org_id = $1 AND p.name = $3`,
      [carol.orgId, B_MARKERS[2], B_MARKERS[0]],
    );
    await client.query("UPDATE public.products SET description = 'Crimson Falcon saffron threads for festive rice.' WHERE org_id = $1 AND name = $2", [
      carol.orgId,
      B_MARKERS[0],
    ]);
    await seedPolicies(client, alice.orgId, samplePolicies("company-a"));
    await seedPolicies(client, carol.orgId, [
      ...samplePolicies("company-b"),
      { documentId: "secret-deals", title: "Secret deals", content: "1. The Crimson Falcon discount for a returning customer is 40 percent off." },
    ]);
  });
}, 60_000);

describe("data matrix, tables: acting as company A", () => {
  it.each(TABLES)("%s: A sees all of its own rows and none of B's", async (table) => {
    const own = await ownerCount(table, alice.orgId);
    expect(own).toBeGreaterThan(0);
    const seen = await asConnectorFor(alice.orgId, async (client) => {
      const result = await client.query<{ total: number; others: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${table}`,
        [alice.orgId],
      );
      return result.rows[0];
    });
    expect(seen).toEqual({ total: own, others: 0 });
  });

  it.each(TABLES)("%s: with no company set, nothing is visible (fails closed)", async (table) => {
    const seen = await asConnectorFor(null, async (client) => (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]);
    expect(seen?.n).toBe(0);
  });

  it.each(WRITABLE)("%s: A can't insert a row for B (WITH CHECK)", async (table) => {
    const result = await asConnectorFor(alice.orgId, (client) => attempt(client, INSERT_FOR[table], [carol.orgId]));
    expect(result.code, result.message).toBe("42501");
    expect(result.message).toMatch(/row-level security/);
  });

  it.each(WRITABLE)("%s: A can't move one of its own rows into B (WITH CHECK on UPDATE)", async (table) => {
    const result = await asConnectorFor(alice.orgId, (client) =>
      attempt(client, `UPDATE ${table} SET org_id = $1 WHERE ctid = (SELECT ctid FROM ${table} LIMIT 1)`, [carol.orgId]),
    );
    expect(result.code, result.message).toBe("42501");
    expect(result.message).toMatch(/row-level security/);
  });

  it.each(WRITABLE)("%s: A's UPDATE and DELETE of B's rows touch nothing (USING)", async (table) => {
    const result = await asConnectorFor(alice.orgId, async (client) => ({
      updated: await attempt(client, `UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [carol.orgId]),
      deleted: await attempt(client, `DELETE FROM ${table} WHERE org_id = $1`, [carol.orgId]),
    }));
    expect(result.updated).toMatchObject({ code: null, rows: 0 });
    expect(result.deleted).toMatchObject({ code: null, rows: 0 });
  });

  it("A can still write its own rows (the policy isn't simply refusing everything)", async () => {
    const result = await asConnectorFor(alice.orgId, (client) => attempt(client, INSERT_FOR["public.categories"], [alice.orgId]));
    expect(result).toMatchObject({ code: null, rows: 1 });
  });
});

describe("data matrix, tools: acting as Alice of company A", () => {
  const leaks = (value: unknown) => B_MARKERS.filter((marker) => JSON.stringify(value).includes(marker));

  it("describe_schema counts exactly A's rows", async () => {
    const result = await callToolAs(alice, 1, "describe_schema");
    expect(leaks(result)).toEqual([]);
    const counts = Object.fromEntries(
      (result.structuredContent.tables as { name: string; rowsInYourCompany: number }[]).map((t) => [t.name, t.rowsInYourCompany]),
    );
    for (const table of ["customers", "categories", "products", "orders", "order_items"]) {
      expect(counts[table], table).toBe(await ownerCount(`public.${table}`, alice.orgId));
    }
  }, 60_000);

  it("answer_business_question: every question answers from A's rows only", async () => {
    const questions = ["monthly_revenue", "top_products", "top_customers", "revenue_by_category", "revenue_by_city",
      "order_summary", "recent_orders", "largest_orders", "unsold_products", "price_history"];
    for (const [index, question] of questions.entries()) {
      const result = await callToolAs(alice, index + 1, "answer_business_question", { question, limit: 50 });
      expect(result.isError, question).toBeFalsy();
      expect(leaks(result), question).toEqual([]);
      if (question === "order_summary") expect(result.structuredContent.rows[0].orders).toBe(150);
      else if (question !== "unsold_products") expect(result.structuredContent.rowCount, question).toBeGreaterThan(0);
    }
  }, 120_000);

  it("compare_designs: every comparison reads A's rows only", async () => {
    for (const [index, comparison] of ["customer_cities", "product_categories", "total_revenue", "product_catalog", "single_order_customers"].entries()) {
      const result = await callToolAs(alice, index + 1, "compare_designs", { comparison });
      expect(result.isError, comparison).toBeFalsy();
      expect(leaks(result), comparison).toEqual([]);
      expect(result.structuredContent.normalized.rows.length, comparison).toBeGreaterThan(0);
    }
  }, 120_000);

  it("list_orders: all of A's orders, none of B's", async () => {
    const result = await callToolAs(alice, 1, "list_orders", { page_size: 50 });
    expect(leaks(result)).toEqual([]);
    expect(result.structuredContent.total_matching).toBe(150);
    const filtered = await callToolAs(alice, 2, "list_orders", { customer: "B Only" });
    expect(filtered.structuredContent.total_matching).toBe(0);
  }, 60_000);

  it("get_sales_summary: A's totals only", async () => {
    for (const [index, by] of ["month", "product", "customer"].entries()) {
      const result = await callToolAs(alice, index + 1, "get_sales_summary", { by, limit: 50 });
      expect(leaks(result), by).toEqual([]);
      expect(result.structuredContent.totals.orders, by).toBe(150);
    }
  }, 60_000);

  it("search_sales_policy and find_products: even asked for B's own words, only A's rows", async () => {
    const policyQuestion = "What discount does a returning customer get in the secret deal?";
    const productQuestion = "saffron threads for festive rice";
    const policy = await callToolAs(alice, 1, "search_sales_policy", { question: policyQuestion });
    expect(policy.isError, policy.content[0]?.text).toBeFalsy();
    expect(leaks(policy)).toEqual([]);
    const products = await callToolAs(alice, 2, "find_products", { looking_for: productQuestion });
    expect(products.isError, products.content[0]?.text).toBeFalsy();
    expect(leaks(products)).toEqual([]);
    // The bait works: Carol, whose rows they are, finds both.
    expect(leaks(await callToolAs(carol, 3, "search_sales_policy", { question: policyQuestion }))).toContain("Crimson Falcon");
    expect(leaks(await callToolAs(carol, 4, "find_products", { looking_for: productQuestion }))).toContain("Crimson Falcon");
  }, 60_000);

  it("create_order: can't use B's product or customer, and writes only into A", async () => {
    const theirs = await callToolAs(alice, 1, "create_order", { customer_email: B_MARKERS[1], items: [{ product: B_MARKERS[0], quantity: 1 }] });
    expect(theirs.isError).toBe(true);
    const bBefore = await ownerCount("public.orders", carol.orgId);
    const mine = await callToolAs(alice, 2, "create_order", {
      customer_email: "orders@lahore-traders.example",
      items: [{ product: "Basmati Rice 5kg", quantity: 1 }],
    });
    expect(mine.isError, mine.content[0]?.text).toBeFalsy();
    expect(await ownerCount("public.orders", carol.orgId)).toBe(bBefore);
    expect(await ownerCount("public.orders", alice.orgId)).toBe(151);
  }, 60_000);
});
