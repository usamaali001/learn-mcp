import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { type TestUser, callToolAs, ownerQuery, rpcAs, seedUser } from "./helpers";

/**
 * list_orders and get_sales_summary, called through the real MCP handler as signed-in users. Same cast
 * as sales-tools.test.ts:
 * - Alice, Company A, the demo data (150 orders)
 * - Carol, Company B, the demo data PLUS one big order (SO-B-ONLY) of a product only B sells
 * - Dave, Company C, no sales data at all
 */
let alice: TestUser;
let carol: TestUser;
let dave: TestUser;
const B_ONLY_PRODUCT = "Saffron Gold 1g (Company B only)";

type Order = { order_ref: string; order_date: string; customer: string; products: string; total: string };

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

/** Calls list_orders page after page until next_cursor is null. */
async function allPages(user: TestUser, args: Record<string, unknown>) {
  const pages: { orders: Order[]; total_matching: number; next_cursor: string | null }[] = [];
  let cursor: string | undefined;
  do {
    const result = await callToolAs(user, pages.length + 1, "list_orders", cursor ? { ...args, cursor } : args);
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    pages.push(result.structuredContent);
    cursor = result.structuredContent.next_cursor ?? undefined;
  } while (cursor !== undefined && pages.length < 50);
  return pages;
}

beforeAll(async () => {
  alice = await seedUser("member");
  carol = await seedUser("member");
  dave = await seedUser("member");
  await withOwnerConnection(async (client) => {
    await client.query("SELECT * FROM staging.copy_demo_company($1)", [alice.orgId]);
    await client.query("SELECT * FROM staging.copy_demo_company($1)", [carol.orgId]);
    await client.query(
      `INSERT INTO public.products (org_id, name, category_id, list_price)
       SELECT $1, $2, min(category_id), 99999 FROM public.categories WHERE org_id = $1`,
      [carol.orgId, B_ONLY_PRODUCT],
    );
    await client.query(
      `INSERT INTO public.orders (org_id, order_ref, order_date, customer_id)
       SELECT $1, 'SO-B-ONLY', '2026-11-30', min(customer_id) FROM public.customers WHERE org_id = $1`,
      [carol.orgId],
    );
    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, o.order_id, p.product_id, 100, 99999
         FROM public.orders o, public.products p
        WHERE o.org_id = $1 AND o.order_ref = 'SO-B-ONLY' AND p.org_id = $1 AND p.name = $2`,
      [carol.orgId, B_ONLY_PRODUCT],
    );
  });
}, 60_000);

describe("the new tools' contracts", () => {
  it("are listed, marked read-only, and take no company, user or SQL as input", async () => {
    const { reply } = await rpcAs(alice, 1, "tools/list");
    const tools = (reply.result?.tools ?? []) as { name: string; annotations?: { readOnlyHint?: boolean }; inputSchema: { properties?: object } }[];
    for (const name of ["list_orders", "get_sales_summary"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, name).toBe(true);
      const inputs = Object.keys(tool?.inputSchema.properties ?? {});
      expect(inputs.filter((input) => /org|company|tenant|user|sql|query/i.test(input)), name).toEqual([]);
    }
  }, 30_000);
});

describe("list_orders paging", () => {
  it("walks all 150 orders in pages of 20, newest first, with no order twice and none missed", async () => {
    const pages = await allPages(alice, { page_size: 20 });
    expect(pages.map((p) => p.orders.length)).toEqual([20, 20, 20, 20, 20, 20, 20, 10]);
    expect(pages.every((p) => p.total_matching === 150)).toBe(true);
    expect(pages.at(-1)?.next_cursor).toBeNull();

    const orders = pages.flatMap((p) => p.orders);
    expect(new Set(orders.map((o) => o.order_ref)).size).toBe(150);
    const dates = orders.map((o) => o.order_date);
    expect(dates).toEqual([...dates].sort().reverse());
    // The page totals add up to the company's revenue.
    expect(orders.reduce((sum, o) => sum + Number(o.total), 0).toFixed(2)).toBe("1730910.00");
  }, 120_000);

  it("keeps a page small: the default is 20 orders, and the text ends with the cursor", async () => {
    const result = await callToolAs(alice, 1, "list_orders");
    expect(result.structuredContent.orders).toHaveLength(20);
    expect(result.content[0]?.text).toContain("20 of 150 matching order(s)");
    expect(result.content[0]?.text).toContain(`next_cursor: ${result.structuredContent.next_cursor}`);
  }, 30_000);

  it("refuses a page size over 50", async () => {
    const { reply } = await rpcAs(alice, 1, "tools/call", { name: "list_orders", arguments: { page_size: 51 } });
    const refused = reply.error !== undefined || (reply.result as { isError?: boolean } | undefined)?.isError === true;
    expect(refused).toBe(true);
  }, 30_000);
});

describe("list_orders filters", () => {
  it("filters by customer name, ignoring case", async () => {
    const pages = await allPages(alice, { customer: "KARACHI", page_size: 50 });
    const orders = pages.flatMap((p) => p.orders);
    const [expected] = await ownerQuery<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.orders o JOIN public.customers c USING (org_id, customer_id)
        WHERE o.org_id = $1 AND c.name ILIKE '%karachi%'`,
      [alice.orgId],
    );
    expect(orders.length).toBeGreaterThan(0);
    expect(orders.length).toBe(expected?.n);
    expect(orders.every((o) => /karachi/i.test(o.customer))).toBe(true);
  }, 60_000);

  it("filters by product name, and still shows every product on the order", async () => {
    const pages = await allPages(alice, { product: "basmati", page_size: 50 });
    const orders = pages.flatMap((p) => p.orders);
    expect(orders.length).toBeGreaterThan(0);
    expect(orders.every((o) => /basmati/i.test(o.products))).toBe(true);
    expect(orders.some((o) => o.products.includes(","))).toBe(true);
  }, 60_000);

  it("filters by date range, inclusive at both ends", async () => {
    const pages = await allPages(alice, { from: "2026-07-01", to: "2026-09-30", page_size: 50 });
    const orders = pages.flatMap((p) => p.orders);
    const [expected] = await ownerQuery<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1 AND order_date BETWEEN '2026-07-01' AND '2026-09-30'`,
      [alice.orgId],
    );
    expect(orders.length).toBe(expected?.n);
    expect(orders.every((o) => o.order_date >= "2026-07-01" && o.order_date <= "2026-09-30")).toBe(true);
  }, 60_000);

  it("treats % and _ in a filter as plain text, not wildcards", async () => {
    const result = await callToolAs(alice, 1, "list_orders", { customer: "%" });
    expect(result.structuredContent.total_matching).toBe(0);
  }, 30_000);

  it("says what to do when from is after to", async () => {
    const result = await callToolAs(alice, 1, "list_orders", { from: "2026-09-30", to: "2026-07-01" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Swap them");
  }, 30_000);
});

describe("list_orders cursors", () => {
  it("refuses a cursor it didn't make, with a recoverable message", async () => {
    for (const cursor of ["not-a-cursor", btoa(JSON.stringify({ after: { date: "2026-01-01", id: -1 }, filters: [null, null, null, null] }))]) {
      const result = await callToolAs(alice, 1, "list_orders", { cursor });
      expect(result.isError, cursor).toBe(true);
      expect(result.content[0]?.text).toContain("Start again without a cursor");
    }
  }, 30_000);

  it("refuses a cursor reused with different filters", async () => {
    const first = await callToolAs(alice, 1, "list_orders", { product: "basmati", page_size: 5 });
    const cursor = first.structuredContent.next_cursor as string;
    expect(cursor).toBeTruthy();
    const result = await callToolAs(alice, 2, "list_orders", { product: "sugar", page_size: 5, cursor });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("different filters");
  }, 30_000);
});

describe("list_orders stays inside the caller's company", () => {
  it("shows Carol her company's own order, and never shows it to Alice or Dave", async () => {
    const carols = await callToolAs(carol, 1, "list_orders", { product: "saffron" });
    expect(carols.structuredContent.orders.map((o: Order) => o.order_ref)).toEqual(["SO-B-ONLY"]);

    const alices = await callToolAs(alice, 1, "list_orders", { product: "saffron" });
    expect(alices.structuredContent.total_matching).toBe(0);

    const daves = await callToolAs(dave, 1, "list_orders");
    expect(daves.structuredContent).toEqual({ orders: [], total_matching: 0, next_cursor: null });
    expect(daves.content[0]?.text).toContain("No orders match");
  }, 30_000);

  it("can't be steered to another company's orders with Carol's cursor", async () => {
    const carols = await callToolAs(carol, 1, "list_orders", { page_size: 1 });
    expect(carols.structuredContent.orders[0].order_ref).toBe("SO-B-ONLY");
    const cursor = carols.structuredContent.next_cursor as string;
    // The cursor only says where to start; the company always comes from Alice's own sign-in.
    const alices = await callToolAs(alice, 1, "list_orders", { page_size: 50, cursor });
    expect(alices.isError).toBeFalsy();
    expect(alices.structuredContent.total_matching).toBe(150);
    expect(alices.structuredContent.orders.map((o: Order) => o.order_ref)).not.toContain("SO-B-ONLY");
  }, 30_000);
});

describe("get_sales_summary", () => {
  it("totals by month add up to the company's revenue", async () => {
    const result = await callToolAs(alice, 1, "get_sales_summary", { by: "month" });
    expect(result.isError).toBeFalsy();
    const { groups, totals, columns } = result.structuredContent as {
      groups: { revenue: string }[];
      totals: { orders: number; revenue: string };
      columns: string[];
    };
    expect(columns).toEqual(["month", "orders", "revenue"]);
    expect(groups).toHaveLength(12);
    expect(groups.reduce((sum, g) => sum + Number(g.revenue), 0).toFixed(2)).toBe("1730910.00");
    expect(totals).toEqual({ orders: 150, customers: 13, units: 1826, revenue: "1730910.00", average_order_value: "11539.40" });
    expect(result.content[0]?.text).toContain("Totals: 150 orders from 13 customers");
  }, 30_000);

  it("by product returns the top few, but the totals still cover every order", async () => {
    const result = await callToolAs(alice, 1, "get_sales_summary", { by: "product", limit: 3 });
    expect(result.structuredContent.columns).toEqual(["product", "units", "revenue"]);
    expect(result.structuredContent.groups).toHaveLength(3);
    expect(result.structuredContent.totals.revenue).toBe("1730910.00");
  }, 30_000);

  it("by customer narrows to a period", async () => {
    const result = await callToolAs(alice, 1, "get_sales_summary", { by: "customer", from: "2026-07-01", to: "2026-09-30" });
    expect(result.structuredContent.period).toEqual({ from: "2026-07-01", to: "2026-09-30" });
    expect(result.structuredContent.totals.orders).toBeLessThan(150);
    expect(result.content[0]?.text).toContain("from 2026-07-01 to 2026-09-30");
  }, 30_000);

  it("refuses an unknown grouping", async () => {
    const { reply } = await rpcAs(alice, 1, "tools/call", { name: "get_sales_summary", arguments: { by: "city" } });
    const refused = reply.error !== undefined || (reply.result as { isError?: boolean } | undefined)?.isError === true;
    expect(refused).toBe(true);
  }, 30_000);

  it("stays inside the caller's company", async () => {
    const carols = await callToolAs(carol, 1, "get_sales_summary", { by: "product", limit: 1 });
    expect(carols.structuredContent.groups[0].product).toBe(B_ONLY_PRODUCT);

    const alices = await callToolAs(alice, 1, "get_sales_summary", { by: "product", limit: 50 });
    expect(alices.structuredContent.groups.map((g: { product: string }) => g.product)).not.toContain(B_ONLY_PRODUCT);

    const daves = await callToolAs(dave, 1, "get_sales_summary", { by: "month" });
    expect(daves.structuredContent.groups).toEqual([]);
    expect(daves.structuredContent.totals.orders).toBe(0);
    expect(daves.content[0]?.text).toContain("No orders in this period.");
  }, 30_000);
});
