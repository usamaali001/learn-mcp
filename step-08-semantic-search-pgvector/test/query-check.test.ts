import { env } from "cloudflare:workers";
import { Client, type QueryResultRow, types as pgTypes } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { answerQuestion } from "../src/tools/answer-business-question";
import { QUESTION_NAMES } from "../src/tools/business-questions";
import { SELECT_SETTINGS } from "../src/tools/company-settings";
import { COMPARISON_LIST, compareDesigns } from "../src/tools/compare-designs";
import { OrderRejected, createOrder } from "../src/tools/create-order";
import { TABLES, describeTables } from "../src/tools/describe-schema";
import { getOrder } from "../src/tools/get-order";
import { salesSummary } from "../src/tools/get-sales-summary";
import { listOrders } from "../src/tools/list-orders";
import { embedProducts, nearestPassages, nearestProducts, prepareDocument, saveDocument } from "../src/search/store";
import { testEmbedder } from "../src/search/test-embedder";
import { ownerQuery } from "./helpers";

/**
 * The query check: does each tool's OWN SQL keep to one company, without help from row-level security?
 *
 * The data matrix can't answer that. Row-level security hides other companies' rows from the Worker's
 * role, so a tool query that forgot `WHERE org_id = $1` still looks right there (planted bug 3 in
 * NOTES.md). This file runs every tool's query function as the OWNER role, which has BYPASSRLS on Neon,
 * on this run's temporary branch only. Here the SQL's own org_id filter is the only thing keeping
 * company B out, so a query that lost it shows B's rows, or totals that include B, and fails.
 *
 * Both layers must hold: the query filters by company AND the database refuses to show anything else.
 */
const A = `query-check-a-${crypto.randomUUID()}`;
const B = `query-check-b-${crypto.randomUUID()}`;
const B_PRODUCT = "Query Check Saffron (B only)";

/** A Db backed by the owner connection, in one transaction that is always rolled back. */
async function asOwnerDb<T>(work: (db: Db) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString: env.TEST_OWNER_DATABASE_URL,
    types: {
      getTypeParser: ((oid: number, format?: "text" | "binary") =>
        oid === 1082 ? (value: string) => value : pgTypes.getTypeParser(oid, format)) as typeof pgTypes.getTypeParser,
    },
  });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    // No set_config here, on purpose: nothing but the query's own WHERE clause picks the company.
    const [bypass] = (await client.query<{ rolbypassrls: boolean }>("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user")).rows;
    if (!bypass?.rolbypassrls) throw new Error("the query check needs a role that bypasses row-level security");
    return await work({
      query: async <Row extends QueryResultRow>(text: string, values: unknown[] = []) => (await client.query<Row>(text, values)).rows,
    });
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

const hasB = (value: unknown) => JSON.stringify(value).includes(B_PRODUCT);

beforeAll(async () => {
  const client = new Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT * FROM staging.copy_demo_company($1)", [A]);
    await client.query("SELECT * FROM staging.copy_demo_company($1)", [B]);
    await client.query(
      `INSERT INTO public.products (org_id, name, category_id, list_price)
       SELECT $1, $2, min(category_id), 99999 FROM public.categories WHERE org_id = $1`,
      [B, B_PRODUCT],
    );
    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, max(o.order_id), max(p.product_id), 100, 99999 FROM public.orders o, public.products p
        WHERE o.org_id = $1 AND p.org_id = $1 AND p.name = $2`,
      [B, B_PRODUCT],
    );
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}, 60_000);

describe("query check: each tool's SQL filters by company on its own (run as a role that bypasses RLS)", () => {
  it("describe_schema counts only A's rows", async () => {
    const tables = await asOwnerDb((db) => describeTables(db, A, [...TABLES]));
    for (const table of tables) {
      const [own] = await ownerQuery<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table.name} WHERE org_id = $1`, [A]);
      expect(table.rowsInYourCompany, table.name).toBe(own?.n);
    }
  });

  it.each(QUESTION_NAMES)("answer_business_question %s reads only A's rows", async (question) => {
    const { rows } = await asOwnerDb((db) => answerQuestion(db, A, { question, limit: 50 }));
    expect(hasB(rows)).toBe(false);
    if (question === "order_summary") expect(rows[0]).toMatchObject({ orders: 150, revenue: "1730910.00" });
  });

  it.each(COMPARISON_LIST)("compare_designs %s reads only A's rows", async (comparison) => {
    const { result } = await asOwnerDb((db) => compareDesigns(db, A, comparison));
    expect(hasB(result)).toBe(false);
    if (comparison === "total_revenue") expect(JSON.stringify(result.normalized.rows)).toContain("1730910.00");
  });

  it("list_orders counts and pages only A's orders", async () => {
    const result = await asOwnerDb((db) => listOrders(db, A, { page_size: 50 }));
    expect(result.total_matching).toBe(150);
    expect(hasB(result)).toBe(false);
  });

  it("get_sales_summary totals only A's orders", async () => {
    for (const by of ["month", "product", "customer"] as const) {
      const result = await asOwnerDb((db) => salesSummary(db, A, { by, limit: 50 }));
      expect(result.totals.orders, by).toBe(150);
      expect(hasB(result), by).toBe(false);
    }
  });

  it("get_order reads only A's order when B has one with the same reference", async () => {
    // The demo copy gives A and B the same references. This is the one whose B version has B's product.
    const [shared] = await ownerQuery<{ order_ref: string }>(
      "SELECT order_ref FROM public.orders WHERE org_id = $1 ORDER BY order_id DESC LIMIT 1",
      [B],
    );
    const ref = shared!.order_ref;
    const [own] = await ownerQuery<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.order_items i JOIN public.orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
        WHERE o.org_id = $1 AND o.order_ref = $2`,
      [A, ref],
    );
    const asA = await asOwnerDb((db) => getOrder(db, A, ref));
    expect(asA?.lines).toHaveLength(own!.n);
    expect(hasB(asA)).toBe(false);
    // The marker really is there to be leaked: B itself sees it.
    expect(hasB(await asOwnerDb((db) => getOrder(db, B, ref)))).toBe(true);
  });

  it("get_company_settings reads only A's row", async () => {
    await asOwnerDb(async (db) => {
      // Only B has settings. (Rolled back with the rest of this transaction.)
      await db.query("INSERT INTO public.company_settings (org_id, currency, updated_by) VALUES ($1, 'EUR', 'query-check')", [B]);
      expect(await db.query(SELECT_SETTINGS, [A])).toEqual([]);
      expect(await db.query(SELECT_SETTINGS, [B])).toEqual([expect.objectContaining({ currency: "EUR" })]);
    });
  });

  it("create_order looks up and writes only in A", async () => {
    await expect(
      asOwnerDb((db) => createOrder(db, A, { customer_email: "orders@lahore-traders.example", items: [{ product: B_PRODUCT, quantity: 1 }] })),
    ).rejects.toBeInstanceOf(OrderRejected);
    const order = await asOwnerDb((db) =>
      createOrder(db, A, { customer_email: "orders@lahore-traders.example", items: [{ product: "Basmati Rice 5kg", quantity: 1 }] }),
    );
    // The next number is A's highest plus one: B's numbers (the same demo numbers) don't count.
    const [last] = await ownerQuery<{ n: number }>(
      "SELECT max(substring(order_ref FROM '^SO-([0-9]+)$')::int) AS n FROM public.orders WHERE org_id = $1",
      [A],
    );
    expect(order.order_ref).toBe(`SO-${(last?.n ?? 0) + 1}`);
  });

  it("the policy and product searches read only A's vectors, and a save replaces only A's document", async () => {
    await asOwnerDb(async (db) => {
      const rule = (text: string) => prepareDocument({ documentId: "returns", title: "Returns", content: `1. ${text}` }, testEmbedder);
      await saveDocument(db, A, await rule("Opened sacks cannot be returned."), "query-check");
      await saveDocument(db, B, await rule("Saffron jars can be returned for a refund."), "query-check");
      await db.query("UPDATE public.products SET description = 'Saffron threads for rice.' WHERE org_id = $1 AND name = $2", [B, B_PRODUCT]);
      await embedProducts(db, A, testEmbedder);
      // embedProducts(A) must not have touched B's products.
      const [untouched] = await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM public.products WHERE org_id = $1 AND embedding_model IS NOT NULL",
        [B],
      );
      expect(untouched?.n).toBe(0);
      await embedProducts(db, B, testEmbedder);

      const [vector] = await testEmbedder.embed(["Saffron jars can be returned for a refund"]);
      const passages = await nearestPassages(db, A, vector!, testEmbedder.model);
      expect(passages.map((p) => p.text)).toEqual(["Opened sacks cannot be returned."]);
      const [saffron] = await testEmbedder.embed(["Saffron threads for rice"]);
      expect(hasB(await nearestProducts(db, A, saffron!, testEmbedder.model))).toBe(false);
      expect(hasB(await nearestProducts(db, B, saffron!, testEmbedder.model))).toBe(true);

      // Replacing A's "returns" leaves B's document of the same name alone.
      expect(await saveDocument(db, A, await rule("No returns."), "query-check")).toEqual({ replaced: true });
      const rows = await db.query<{ org_id: string; content: string }>(
        "SELECT org_id, content FROM public.policy_passages WHERE org_id = ANY($1) ORDER BY org_id",
        [[A, B]],
      );
      expect(rows).toEqual([
        { org_id: A, content: "No returns." },
        { org_id: B, content: "Saffron jars can be returned for a refund." },
      ]);
    });
  });
});
