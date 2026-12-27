import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { type Db, forTenant } from "../db/client";
import { databaseFailure } from "./errors";
import { Cell, markdownTable, type Row } from "./format";

/**
 * compare_designs: asks the SAME question of the old flat spreadsheet (staging.flat_sales) and of the
 * normalized tables, and reports where the answers differ and which anomaly causes it. It is how the
 * user (and the model) can see why the data was normalized, on their own company's data.
 *
 * Like the other tools: fixed queries only, every one filtered by the caller's company ($1).
 */

interface Side {
  source: string;
  columns: string[];
  rows: Row[];
}

export interface Comparison {
  anomaly: string;
  explanation: string;
  spreadsheet: Side;
  normalized: Side;
  differences: string[];
}

type Compare = (db: Db, orgId: string) => Promise<Comparison>;

const MAX_ROWS = 50;

const customerCities: Compare = async (db, orgId) => {
  const sheet = await db.query<{ customer: string; city: string; sheet_rows: number }>(
    `SELECT customer_name AS customer, customer_city AS city, count(*)::int AS sheet_rows
       FROM staging.flat_sales WHERE org_id = $1
      GROUP BY customer_name, customer_city ORDER BY 1, 2 LIMIT ${MAX_ROWS}`,
    [orgId],
  );
  const table = await db.query<{ customer: string; city: string }>(
    `SELECT name AS customer, city FROM public.customers WHERE org_id = $1 ORDER BY name LIMIT ${MAX_ROWS}`,
    [orgId],
  );
  const differences: string[] = [];
  for (const customer of new Set(sheet.map((row) => row.customer))) {
    const cities = sheet.filter((row) => row.customer === customer);
    if (cities.length < 2) continue;
    const now = table.find((row) => row.customer === customer)?.city ?? "unknown";
    differences.push(
      `${customer}: the spreadsheet gives ${cities.length} cities (${cities.map((c) => `${c.city} on ${c.sheet_rows} rows`).join(", ")}); ` +
        `the customers table has one, ${now}.`,
    );
  }
  return {
    anomaly: "update anomaly",
    explanation:
      "The spreadsheet repeats a customer's city on every order line, so when a customer moves, every one of " +
      "those rows must be changed, and any row that is missed contradicts the others. The customers table " +
      "stores the city once, so a move is a one-row change.",
    spreadsheet: { source: "staging.flat_sales", columns: ["customer", "city", "sheet_rows"], rows: sheet },
    normalized: { source: "public.customers", columns: ["customer", "city"], rows: table },
    differences,
  };
};

const productCategories: Compare = async (db, orgId) => {
  const sheet = await db.query<{ product: string; category: string; sheet_rows: number }>(
    `SELECT product_name AS product, category, count(*)::int AS sheet_rows
       FROM staging.flat_sales WHERE org_id = $1
      GROUP BY product_name, category ORDER BY 1, 2 LIMIT ${MAX_ROWS}`,
    [orgId],
  );
  const table = await db.query<{ product: string; category: string }>(
    `SELECT p.name AS product, c.name AS category
       FROM public.products p JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1 ORDER BY p.name LIMIT ${MAX_ROWS}`,
    [orgId],
  );
  const differences: string[] = [];
  for (const product of new Set(sheet.map((row) => row.product))) {
    const categories = sheet.filter((row) => row.product === product);
    if (product.includes(",")) {
      differences.push(`"${product}" is one spreadsheet cell holding several products (not 1NF): it can't be counted per product.`);
    } else if (categories.length > 1) {
      const now = table.find((row) => row.product === product)?.category ?? "unknown";
      differences.push(
        `${product}: the spreadsheet files it under ${categories.map((c) => `"${c.category}" (${c.sheet_rows} rows)`).join(" and ")}; ` +
          `the products table gives it one category, "${now}".`,
      );
    }
  }
  return {
    anomaly: "update anomaly and a first normal form break",
    explanation:
      "The spreadsheet types a product's category on every row, so the same product can end up under two " +
      "categories, and some cells hold several products at once. The normalized design keeps one row per " +
      "product pointing to one category, and one product per order line.",
    spreadsheet: { source: "staging.flat_sales", columns: ["product", "category", "sheet_rows"], rows: sheet },
    normalized: { source: "public.products + public.categories", columns: ["product", "category"], rows: table },
    differences,
  };
};

const totalRevenue: Compare = async (db, orgId) => {
  // CASE guards the casts: a cell such as '1, 5' is not a number, and casting it would fail the query.
  const [sheet] = await db.query<{ sheet_rows: number; summable_rows: number; revenue: string | null }>(
    `SELECT count(*)::int AS sheet_rows,
            count(*) FILTER (WHERE quantity ~ '^[0-9]+$' AND unit_price ~ '^[0-9]+(\\.[0-9]+)?$')::int AS summable_rows,
            sum(CASE WHEN quantity ~ '^[0-9]+$' AND unit_price ~ '^[0-9]+(\\.[0-9]+)?$'
                     THEN quantity::int * unit_price::numeric END)::numeric(14,2) AS revenue
       FROM staging.flat_sales WHERE org_id = $1`,
    [orgId],
  );
  const [table] = await db.query<{ order_lines: number; revenue: string | null }>(
    `SELECT count(*)::int AS order_lines, sum(quantity * unit_price)::numeric(14,2) AS revenue
       FROM public.order_items WHERE org_id = $1`,
    [orgId],
  );
  const differences: string[] = [];
  if (sheet && table && sheet.summable_rows < sheet.sheet_rows) {
    const missing = (Number(table.revenue ?? 0) - Number(sheet.revenue ?? 0)).toFixed(2);
    differences.push(
      `Only ${sheet.summable_rows} of the spreadsheet's ${sheet.sheet_rows} rows can be added up: the other ` +
        `${sheet.sheet_rows - sheet.summable_rows} hold several quantities or prices in one cell. So the spreadsheet ` +
        `total is ${sheet.revenue ?? "0.00"} against ${table.revenue ?? "0.00"} from order_items, ${missing} short.`,
    );
  }
  return {
    anomaly: "first normal form break",
    explanation:
      "A spreadsheet cell that holds two values (\"1, 5\") is text, not a number, so a database can't add it up. " +
      "Splitting it into one row per product (1NF) and typing the columns makes every line count.",
    spreadsheet: { source: "staging.flat_sales", columns: ["sheet_rows", "summable_rows", "revenue"], rows: sheet ? [sheet] : [] },
    normalized: { source: "public.order_items", columns: ["order_lines", "revenue"], rows: table ? [table] : [] },
    differences,
  };
};

const productCatalog: Compare = async (db, orgId) => {
  const sheet = await db.query<{ product: string; sheet_rows: number }>(
    `SELECT product_name AS product, count(*)::int AS sheet_rows
       FROM staging.flat_sales WHERE org_id = $1 GROUP BY product_name ORDER BY 1 LIMIT ${MAX_ROWS}`,
    [orgId],
  );
  const table = await db.query<{ product: string; list_price: string; times_sold: number }>(
    `SELECT p.name AS product, p.list_price,
            (SELECT count(*)::int FROM public.order_items i WHERE i.org_id = p.org_id AND i.product_id = p.product_id) AS times_sold
       FROM public.products p WHERE p.org_id = $1 ORDER BY p.name LIMIT ${MAX_ROWS}`,
    [orgId],
  );
  // Names from multi-product cells count as sold too.
  const inSheet = new Set(sheet.flatMap((row) => row.product.split(",").map((name) => name.trim())));
  const differences = table
    .filter((row) => !inSheet.has(row.product))
    .map((row) => `${row.product} (list price ${row.list_price}) is in the catalog but can't be in the spreadsheet: it has never been sold.`);
  return {
    anomaly: "insert anomaly",
    explanation:
      "In the spreadsheet a row is a sale, so a product (or a category, or a customer) can't be recorded until " +
      "someone buys it. The products table holds the catalog on its own, so new products exist before their first sale.",
    spreadsheet: { source: "staging.flat_sales", columns: ["product", "sheet_rows"], rows: sheet },
    normalized: { source: "public.products", columns: ["product", "list_price", "times_sold"], rows: table },
    differences,
  };
};

const singleOrderCustomers: Compare = async (db, orgId) => {
  const sheet = await db.query<{ customer: string; email: string; city: string; order_ref: string; sheet_rows: number }>(
    `SELECT min(customer_name) AS customer, customer_email AS email, min(customer_city) AS city,
            min(order_ref) AS order_ref, count(*)::int AS sheet_rows
       FROM staging.flat_sales WHERE org_id = $1
      GROUP BY customer_email HAVING count(DISTINCT order_ref) = 1 ORDER BY 1 LIMIT ${MAX_ROWS}`,
    [orgId],
  );
  const table = await db.query<{ customer: string; email: string; city: string; orders: number }>(
    `SELECT c.name AS customer, c.email, c.city, count(o.order_id)::int AS orders
       FROM public.customers c
       LEFT JOIN public.orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      WHERE c.org_id = $1
      GROUP BY c.customer_id, c.name, c.email, c.city HAVING count(o.order_id) <= 1 ORDER BY 1 LIMIT ${MAX_ROWS}`,
    [orgId],
  );
  const differences = sheet.map(
    (row) =>
      `${row.customer} has one order (${row.order_ref}, ${row.sheet_rows} spreadsheet rows). Deleting that order from the ` +
      `spreadsheet deletes the only record of the customer's email and city too; in the normalized design the ` +
      `order goes and the customers row stays.`,
  );
  return {
    anomaly: "delete anomaly",
    explanation:
      "When facts about two things (an order and a customer) share one row, deleting one deletes the other. " +
      "The normalized design keeps customers in their own table, so cancelling an order never loses a customer.",
    spreadsheet: { source: "staging.flat_sales", columns: ["customer", "email", "city", "order_ref", "sheet_rows"], rows: sheet },
    normalized: { source: "public.customers + public.orders", columns: ["customer", "email", "city", "orders"], rows: table },
    differences,
  };
};

const COMPARISONS = {
  customer_cities: customerCities,
  product_categories: productCategories,
  total_revenue: totalRevenue,
  product_catalog: productCatalog,
  single_order_customers: singleOrderCustomers,
} as const;

const COMPARISON_NAMES = Object.keys(COMPARISONS) as [keyof typeof COMPARISONS, ...(keyof typeof COMPARISONS)[]];

const CompareDesignsInput = z.object({
  comparison: z
    .enum(COMPARISON_NAMES)
    .describe(
      "Which question to ask of both designs. customer_cities: each customer's city (update anomaly). " +
        "product_categories: each product's category (update anomaly, several products in one cell). " +
        "total_revenue: total sales (cells that hold two values). product_catalog: which products exist " +
        "(insert anomaly). single_order_customers: customers with only one order (delete anomaly).",
    ),
});

const SideOutput = z.object({
  source: z.string().describe("The table(s) this side was read from."),
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), Cell)),
});

const CompareDesignsOutput = z.object({
  comparison: z.enum(COMPARISON_NAMES),
  anomaly: z.string().describe("The kind of problem the flat design has here."),
  explanation: z.string().describe("Why the flat design gets it wrong and how the normalized design avoids it."),
  spreadsheet: SideOutput.describe("The answer from the old flat spreadsheet table."),
  normalized: SideOutput.describe("The answer from the normalized tables the other tools use."),
  differences: z.array(z.string()).describe("Each place the two answers disagree, in plain words. Empty if they agree."),
});

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_LIST = COMPARISON_NAMES;

/** The queries behind compare_designs, for one company. Kept apart so the query check can run them. */
export async function compareDesigns(db: Db, orgId: string, comparison: ComparisonName): Promise<{ result: Comparison; hasData: boolean }> {
  const result = await COMPARISONS[comparison](db, orgId);
  const [check] = await db.query<{ has_data: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1)
         OR EXISTS (SELECT 1 FROM public.orders WHERE org_id = $1) AS has_data`,
    [orgId],
  );
  return { result, hasData: check?.has_data === true };
}

export function registerCompareDesigns(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized design",
      description:
        "Asks the same question of the company's old flat sales spreadsheet and of the normalized tables, and " +
        "reports where they disagree and why (update, insert and delete anomalies, and cells holding several " +
        "values). Use it when the user asks why the data was normalized, why the spreadsheet showed something " +
        "odd (such as a customer with two cities), or how the old and new designs differ. For sales figures use " +
        "answer_business_question instead.",
      inputSchema: CompareDesignsInput,
      outputSchema: CompareDesignsOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison }) => {
      let result: Comparison;
      let hasData: boolean;
      try {
        ({ result, hasData } = await forTenant(tenant, (db) => compareDesigns(db, tenant.orgId, comparison)));
      } catch (error) {
        return databaseFailure("compare_designs", error, "Try the same comparison once more in a moment.");
      }

      const differences = !hasData
        ? ["The signed-in user's company has no sales data yet, so there is nothing to compare. Tell the user their company's data hasn't been loaded."]
        : result.differences.length > 0
          ? result.differences
          : ["The two designs agree on this question for this company."];

      const text = [
        `${comparison} (${result.anomaly}): ${result.explanation}`,
        `Differences:\n${differences.map((d) => `- ${d}`).join("\n")}`,
        `Spreadsheet (${result.spreadsheet.source}):\n${markdownTable(result.spreadsheet.columns, result.spreadsheet.rows)}`,
        `Normalized (${result.normalized.source}):\n${markdownTable(result.normalized.columns, result.normalized.rows)}`,
      ].join("\n\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { comparison, ...result, differences },
      };
    },
  );
}
