import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { type TestUser, callToolAs, ownerQuery, rpcAs, seedUser } from "./helpers";

/**
 * create_order, called through the real MCP handler. The cast:
 * - Alice, Company A, the demo data
 * - Carol, Company B, the demo data PLUS a product and a customer only B has
 * - Eve, Company E, the demo data, used for the price-change test so it can't disturb Alice's counts
 */
let alice: TestUser;
let carol: TestUser;
let eve: TestUser;
const B_ONLY_PRODUCT = "Saffron Gold 1g (Company B only)";
const B_ONLY_EMAIL = "buyer@company-b-only.example";
const CUSTOMER = "orders@lahore-traders.example";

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

/** Counts rows as the owner, so the test sees the truth, not what the tool reports. */
async function counts(orgId: string) {
  const [row] = await ownerQuery<{ orders: number; items: number }>(
    `SELECT (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS orders,
            (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS items`,
    [orgId],
  );
  return row;
}

async function listPrice(orgId: string, name: string): Promise<string> {
  const [row] = await ownerQuery<{ list_price: string }>(
    "SELECT list_price::text AS list_price FROM public.products WHERE org_id = $1 AND name = $2",
    [orgId, name],
  );
  return row?.list_price ?? "missing";
}

/** True when the call was refused, either by the input schema or by the tool. */
async function refused(user: TestUser, args: Record<string, unknown>) {
  const { reply } = await rpcAs(user, 1, "tools/call", { name: "create_order", arguments: args });
  return reply.error !== undefined || (reply.result as { isError?: boolean } | undefined)?.isError === true;
}

beforeAll(async () => {
  alice = await seedUser("member");
  carol = await seedUser("member");
  eve = await seedUser("member");
  await withOwnerConnection(async (client) => {
    for (const user of [alice, carol, eve]) {
      await client.query("SELECT * FROM staging.copy_demo_company($1)", [user.orgId]);
    }
    await client.query(
      `INSERT INTO public.products (org_id, name, category_id, list_price)
       SELECT $1, $2, min(category_id), 99999 FROM public.categories WHERE org_id = $1`,
      [carol.orgId, B_ONLY_PRODUCT],
    );
    await client.query("INSERT INTO public.customers (org_id, name, email, city) VALUES ($1, 'B Only Buyer', $2, 'Multan')", [
      carol.orgId,
      B_ONLY_EMAIL,
    ]);
  });
}, 60_000);

describe("create_order's contract", () => {
  it("is marked as a write that adds (not destructive, not idempotent), and takes no company, user or price", async () => {
    const { reply } = await rpcAs(alice, 1, "tools/list");
    const tools = (reply.result?.tools ?? []) as {
      name: string;
      annotations?: Record<string, boolean>;
      inputSchema: { properties?: Record<string, { items?: { properties?: object } }> };
    }[];
    const tool = tools.find((t) => t.name === "create_order");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    const inputs = [
      ...Object.keys(tool?.inputSchema.properties ?? {}),
      ...Object.keys(tool?.inputSchema.properties?.["items"]?.items?.properties ?? {}),
    ];
    expect(inputs.sort()).toEqual(["customer_email", "items", "order_date", "product", "quantity"]);
  }, 30_000);
});

describe("create_order saves an order", () => {
  it("writes the order and its lines together, with the next order number and the list prices", async () => {
    const before = await counts(alice.orgId);
    const [last] = await ownerQuery<{ n: number }>(
      "SELECT max(substring(order_ref FROM '^SO-([0-9]+)$')::int) AS n FROM public.orders WHERE org_id = $1",
      [alice.orgId],
    );
    const basmati = await listPrice(alice.orgId, "Basmati Rice 5kg");
    const tea = await listPrice(alice.orgId, "Green Tea 25 bags");

    const result = await callToolAs(alice, 1, "create_order", {
      customer_email: CUSTOMER,
      order_date: "2026-12-01",
      items: [
        { product: "Basmati Rice 5kg", quantity: 2 },
        { product: "Green Tea 25 bags", quantity: 3 },
      ],
    });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    const order = result.structuredContent;
    expect(order.order_ref).toBe(`SO-${(last?.n ?? 0) + 1}`);
    expect(order.order_date).toBe("2026-12-01");
    expect(order.customer.name).toBe("Lahore Traders");
    expect(order.lines).toEqual([
      { product: "Basmati Rice 5kg", quantity: 2, unit_price: basmati, amount: (2 * Number(basmati)).toFixed(2) },
      { product: "Green Tea 25 bags", quantity: 3, unit_price: tea, amount: (3 * Number(tea)).toFixed(2) },
    ]);
    expect(order.total).toBe((2 * Number(basmati) + 3 * Number(tea)).toFixed(2));
    expect(result.content[0]?.text).toContain(`Created order ${order.order_ref}`);

    expect(await counts(alice.orgId)).toEqual({ orders: (before?.orders ?? 0) + 1, items: (before?.items ?? 0) + 2 });
  }, 30_000);

  it("matches the email and product names without caring about case, and defaults the date to today", async () => {
    const result = await callToolAs(alice, 1, "create_order", {
      customer_email: CUSTOMER.toUpperCase(),
      items: [{ product: "BASMATI RICE 5KG", quantity: 1 }],
    });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    const [today] = await ownerQuery<{ d: string }>("SELECT CURRENT_DATE::text AS d");
    expect(result.structuredContent.order_date).toBe(today?.d);
    expect(result.structuredContent.lines[0].product).toBe("Basmati Rice 5kg");
  }, 30_000);

  it("shows the new order first in list_orders", async () => {
    const created = await callToolAs(alice, 1, "create_order", {
      customer_email: CUSTOMER,
      items: [{ product: "Iodized Salt 800g", quantity: 5 }],
    });
    const listed = await callToolAs(alice, 2, "list_orders", { page_size: 1 });
    expect(listed.structuredContent.orders[0].order_ref).toBe(created.structuredContent.order_ref);
  }, 30_000);

  it("gives two orders made at the same moment different numbers", async () => {
    const args = { customer_email: CUSTOMER, items: [{ product: "Sella Rice 5kg", quantity: 1 }] };
    const [first, second] = await Promise.all([callToolAs(alice, 1, "create_order", args), callToolAs(alice, 2, "create_order", args)]);
    expect(first.isError, first.content[0]?.text).toBeFalsy();
    expect(second.isError, second.content[0]?.text).toBeFalsy();
    expect(first.structuredContent.order_ref).not.toBe(second.structuredContent.order_ref);
  }, 30_000);

  it("keeps the price an order was sold at when the list price changes later", async () => {
    const created = await callToolAs(eve, 1, "create_order", { customer_email: CUSTOMER, items: [{ product: "Black Tea 950g", quantity: 4 }] });
    const soldAt = created.structuredContent.lines[0].unit_price as string;
    await withOwnerConnection(async (client) => {
      await client.query("UPDATE public.products SET list_price = list_price + 100 WHERE org_id = $1 AND name = 'Black Tea 950g'", [eve.orgId]);
    });
    const [line] = await ownerQuery<{ unit_price: string }>(
      `SELECT i.unit_price::text AS unit_price FROM public.order_items i JOIN public.orders o USING (org_id, order_id)
        WHERE o.org_id = $1 AND o.order_ref = $2`,
      [eve.orgId, created.structuredContent.order_ref],
    );
    expect(line?.unit_price).toBe(soldAt);
    expect(await listPrice(eve.orgId, "Black Tea 950g")).toBe((Number(soldAt) + 100).toFixed(2));
  }, 30_000);
});

describe("create_order refuses bad requests, and saves nothing", () => {
  it("refuses an unknown product, even when the other products are fine (all or nothing)", async () => {
    const before = await counts(alice.orgId);
    const result = await callToolAs(alice, 1, "create_order", {
      customer_email: CUSTOMER,
      items: [
        { product: "Basmati Rice 5kg", quantity: 1 },
        { product: "Mango Juice 1L", quantity: 1 },
      ],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('no product named "Mango Juice 1L"');
    expect(result.content[0]?.text).toContain("Nothing was saved");
    expect(await counts(alice.orgId)).toEqual(before);
  }, 30_000);

  it("refuses an unknown customer email", async () => {
    const before = await counts(alice.orgId);
    const result = await callToolAs(alice, 1, "create_order", {
      customer_email: "nobody@nowhere.example",
      items: [{ product: "Basmati Rice 5kg", quantity: 1 }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("No customer in this company has the email nobody@nowhere.example");
    expect(await counts(alice.orgId)).toEqual(before);
  }, 30_000);

  it("refuses a future date", async () => {
    const result = await callToolAs(alice, 1, "create_order", {
      customer_email: CUSTOMER,
      order_date: "2099-01-01",
      items: [{ product: "Basmati Rice 5kg", quantity: 1 }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("in the future");
  }, 30_000);

  it("refuses inputs outside the schema: duplicates, no items, 21 items, a zero quantity, a bad email", async () => {
    const before = await counts(alice.orgId);
    const line = (product: string, quantity = 1) => ({ product, quantity });
    expect(await refused(alice, { customer_email: CUSTOMER, items: [line("Basmati Rice 5kg"), line("basmati rice 5kg")] })).toBe(true);
    expect(await refused(alice, { customer_email: CUSTOMER, items: [] })).toBe(true);
    expect(await refused(alice, { customer_email: CUSTOMER, items: Array.from({ length: 21 }, (_, i) => line(`P${i}`)) })).toBe(true);
    expect(await refused(alice, { customer_email: CUSTOMER, items: [line("Basmati Rice 5kg", 0)] })).toBe(true);
    expect(await refused(alice, { customer_email: "not-an-email", items: [line("Basmati Rice 5kg")] })).toBe(true);
    expect(await refused(alice, { customer_email: CUSTOMER, items: [{ product: "Basmati Rice 5kg", quantity: 1, unit_price: 1 }] })).toBe(
      false, // An extra unit_price is ignored, never used: the price always comes from the product.
    );
    const after = await counts(alice.orgId);
    expect(after?.orders).toBe((before?.orders ?? 0) + 1);
  }, 60_000);
});

describe("create_order stays inside the caller's company", () => {
  it("treats another company's product exactly like one that doesn't exist", async () => {
    const theirs = await callToolAs(alice, 1, "create_order", { customer_email: CUSTOMER, items: [{ product: B_ONLY_PRODUCT, quantity: 1 }] });
    const nowhere = await callToolAs(alice, 2, "create_order", { customer_email: CUSTOMER, items: [{ product: "Made Up 1kg", quantity: 1 }] });
    expect(theirs.isError).toBe(true);
    expect(theirs.content[0]?.text.replace(B_ONLY_PRODUCT, "X")).toBe(nowhere.content[0]?.text.replace("Made Up 1kg", "X"));
  }, 30_000);

  it("treats another company's customer exactly like one that doesn't exist", async () => {
    const theirs = await callToolAs(alice, 1, "create_order", { customer_email: B_ONLY_EMAIL, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    const nowhere = await callToolAs(alice, 2, "create_order", { customer_email: "x@nowhere.example", items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    expect(theirs.isError).toBe(true);
    expect(theirs.content[0]?.text.replace(B_ONLY_EMAIL, "X")).toBe(nowhere.content[0]?.text.replace("x@nowhere.example", "X"));
  }, 30_000);

  it("writes only to the caller's company: Carol's order never shows up for Alice", async () => {
    const aliceBefore = await counts(alice.orgId);
    const created = await callToolAs(carol, 1, "create_order", {
      customer_email: B_ONLY_EMAIL,
      items: [{ product: B_ONLY_PRODUCT, quantity: 2 }],
    });
    expect(created.isError, created.content[0]?.text).toBeFalsy();
    // Order numbers are per company (Alice may have her own SO-10151), so find it by its B-only product.
    const rows = await ownerQuery<{ org_id: string }>(
      `SELECT DISTINCT o.org_id FROM public.orders o
         JOIN public.order_items i USING (org_id, order_id)
         JOIN public.products p USING (org_id, product_id)
        WHERE o.order_ref = $1 AND p.name = $2`,
      [created.structuredContent.order_ref, B_ONLY_PRODUCT],
    );
    expect(rows).toEqual([{ org_id: carol.orgId }]);
    expect(await counts(alice.orgId)).toEqual(aliceBefore);
    const alices = await callToolAs(alice, 1, "list_orders", { product: "saffron" });
    expect(alices.structuredContent.total_matching).toBe(0);
  }, 30_000);
});
