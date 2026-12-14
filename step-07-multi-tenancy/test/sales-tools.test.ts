import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { type TestUser, callToolAs, rpcAs, seedUser } from "./helpers";

/**
 * The three sales tools, called through the real MCP handler as signed-in users, against this run's
 * own Neon branch. The cast:
 * - Alice, member of Company A, which has the demo data
 * - Carol, member of Company B, which has the demo data PLUS one big order of a product only B sells
 * - Dave, member of Company C, which has no sales data at all
 *
 * If any tool ever read past its company, Alice would see Company B's product, or Dave would see rows.
 */
let alice: TestUser;
let carol: TestUser;
let dave: TestUser;
const B_ONLY_PRODUCT = "Saffron Gold 1g (Company B only)";

/** Writes for the test setup. Committed, but only on this run's temporary branch. */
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

const SALES_TOOLS = ["describe_schema", "answer_business_question", "compare_designs"];

describe("the sales tools' contracts", () => {
  it("are listed for a member, marked read-only, and take no company, user or SQL as input", async () => {
    const { reply } = await rpcAs(alice, 1, "tools/list");
    const tools = (reply.result?.tools ?? []) as { name: string; annotations?: { readOnlyHint?: boolean }; inputSchema: { properties?: object } }[];
    for (const name of SALES_TOOLS) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, name).toBe(true);
      const inputs = Object.keys(tool?.inputSchema.properties ?? {});
      expect(inputs.filter((input) => /org|company|tenant|user|sql|query/i.test(input)), name).toEqual([]);
    }
  }, 30_000);
});

describe("describe_schema", () => {
  it("describes the five tables from the database's own catalog, with the company in every key", async () => {
    const result = await callToolAs(alice, 1, "describe_schema");
    expect(result.isError).toBeFalsy();
    const tables = result.structuredContent.tables as {
      name: string;
      description: string;
      rowsInYourCompany: number;
      constraints: { kind: string; definition: string }[];
    }[];
    expect(tables.map((t) => t.name)).toEqual(["customers", "categories", "products", "orders", "order_items"]);
    expect(tables.map((t) => t.rowsInYourCompany)).toEqual([13, 7, 13, 150, 342]);
    expect(tables[4]?.description).toContain("One row per order line");
    for (const table of tables) {
      for (const key of table.constraints.filter((k) => k.kind === "primary key" || k.kind === "foreign key")) {
        expect(key.definition, `${table.name}: ${key.definition}`).toMatch(/^(PRIMARY|FOREIGN) KEY \(org_id, /);
      }
    }
  }, 30_000);

  it("can describe one table", async () => {
    const result = await callToolAs(alice, 1, "describe_schema", { table: "order_items" });
    const [table] = result.structuredContent.tables;
    expect(table.name).toBe("order_items");
    expect(table.columns.find((c: { name: string }) => c.name === "unit_price").description).toContain("copy on purpose");
  }, 30_000);
});

describe("answer_business_question", () => {
  it("answers the summary question for the caller's company", async () => {
    const result = await callToolAs(alice, 1, "answer_business_question", { question: "order_summary" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.rows).toEqual([
      {
        orders: 150,
        customers: 13,
        units: 1826,
        revenue: "1730910.00",
        average_order_value: "11539.40",
        first_order: "2025-12-02",
        last_order: "2026-11-30",
      },
    ]);
  }, 30_000);

  it("gives monthly totals that add up to the same revenue", async () => {
    const result = await callToolAs(alice, 1, "answer_business_question", { question: "monthly_revenue" });
    const rows = result.structuredContent.rows as { month: string; revenue: string }[];
    expect(rows).toHaveLength(12);
    expect(rows.reduce((sum, row) => sum + Number(row.revenue), 0).toFixed(2)).toBe("1730910.00");
  }, 30_000);

  it("narrows to a period and respects the limit", async () => {
    const result = await callToolAs(alice, 1, "answer_business_question", {
      question: "top_customers",
      from: "2026-07-01",
      to: "2026-09-30",
      limit: 3,
    });
    expect(result.structuredContent.period).toEqual({ from: "2026-07-01", to: "2026-09-30" });
    expect(result.structuredContent.rows).toHaveLength(3);
  }, 30_000);

  it("shows both prices Basmati Rice sold at", async () => {
    const result = await callToolAs(alice, 1, "answer_business_question", { question: "price_history" });
    const basmati = (result.structuredContent.rows as { product: string; sold_at: string }[]).filter(
      (row) => row.product === "Basmati Rice 5kg",
    );
    expect(basmati.map((row) => row.sold_at)).toEqual(["1850.00", "1950.00"]);
  }, 30_000);

  it("puts every row in the text too, for clients that show the model only the text", async () => {
    const result = await callToolAs(alice, 1, "answer_business_question", { question: "price_history" });
    const rows = result.structuredContent.rows as { product: string }[];
    expect(rows.length).toBe(18); // 12 products sold, 6 of them at two prices: more than a screenful
    const text = result.content[0]?.text ?? "";
    for (const product of new Set(rows.map((row) => row.product))) expect(text).toContain(product);
    expect(text.split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| ---")).length).toBe(rows.length + 1);
  }, 30_000);

  it("finds Honey 500g as an unsold product", async () => {
    const result = await callToolAs(alice, 1, "answer_business_question", { question: "unsold_products" });
    expect(result.structuredContent.rows).toEqual([{ product: "Honey 500g", category: "Pantry", list_price: "950.00" }]);
  }, 30_000);

  it("returns recoverable errors for a backwards period and an unknown question", async () => {
    const backwards = await callToolAs(alice, 1, "answer_business_question", {
      question: "monthly_revenue",
      from: "2026-12-01",
      to: "2026-01-01",
    });
    expect(backwards.isError).toBe(true);
    expect(backwards.content[0]?.text).toContain("from (2026-12-01) is after to (2026-01-01)");

    const unknown = await callToolAs(alice, 2, "answer_business_question", { question: "DROP TABLE orders" });
    expect(unknown.isError).toBe(true);
  }, 30_000);
});

describe("compare_designs", () => {
  it.each([
    ["customer_cities", "Karachi Foods: the spreadsheet gives 2 cities"],
    ["product_categories", "Cooking Oil 5L: the spreadsheet files it under"],
    ["total_revenue", "Only 330 of the spreadsheet's 336 rows can be added up"],
    ["product_catalog", "Honey 500g (list price 950.00) is in the catalog"],
    ["single_order_customers", "Quetta General Store has one order"],
  ])("%s finds the anomaly", async (comparison, expected) => {
    const result = await callToolAs(alice, 1, "compare_designs", { comparison });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.differences.join("\n")).toContain(expected);
  }, 30_000);
});

describe("tenant isolation: every answer is the caller's company only", () => {
  it("shows Company B's own product to Carol, and never to Alice", async () => {
    const forCarol = await callToolAs(carol, 1, "answer_business_question", { question: "top_products", limit: 1 });
    expect(forCarol.structuredContent.rows[0].product).toBe(B_ONLY_PRODUCT);

    const forAlice = await callToolAs(alice, 1, "answer_business_question", { question: "top_products", limit: 50 });
    expect(JSON.stringify(forAlice)).not.toContain("Saffron");
  }, 30_000);

  it("ignores a company slipped into the arguments: the token decides", async () => {
    const result = await callToolAs(alice, 1, "answer_business_question", {
      question: "top_products",
      limit: 50,
      org_id: carol.orgId,
      orgId: carol.orgId,
    });
    expect(JSON.stringify(result)).not.toContain("Saffron");
  }, 30_000);

  it("counts only the caller's rows in describe_schema", async () => {
    const forCarol = await callToolAs(carol, 1, "describe_schema", { table: "products" });
    expect(forCarol.structuredContent.tables[0].rowsInYourCompany).toBe(14);
    const forDave = await callToolAs(dave, 1, "describe_schema");
    expect(forDave.structuredContent.tables.map((t: { rowsInYourCompany: number }) => t.rowsInYourCompany)).toEqual([0, 0, 0, 0, 0]);
  }, 30_000);

  it("gives a company with no data empty answers and says why, not another company's rows", async () => {
    const top = await callToolAs(dave, 1, "answer_business_question", { question: "top_products" });
    expect(top.isError).toBeFalsy();
    expect(top.structuredContent.rows).toEqual([]);
    expect(top.structuredContent.note).toContain("no sales data yet");

    const compare = await callToolAs(dave, 2, "compare_designs", { comparison: "customer_cities" });
    expect(compare.structuredContent.spreadsheet.rows).toEqual([]);
    expect(compare.structuredContent.normalized.rows).toEqual([]);
    expect(compare.structuredContent.differences[0]).toContain("no sales data yet");
  }, 30_000);
});
