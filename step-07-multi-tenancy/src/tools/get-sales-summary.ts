import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { type Db, forTenant } from "../db/client";
import { QUESTIONS, type QuestionName } from "./business-questions";
import { databaseFailure, toolError } from "./errors";
import { Cell, markdownTable, type Row } from "./format";

/**
 * get_sales_summary: totals grouped by month, product or customer, plus the grand total for the period.
 *
 * It reuses step 5's reviewed queries (business-questions.ts) instead of writing new ones: "by month"
 * is monthly_revenue, "by product" is top_products, "by customer" is top_customers, and the grand
 * total is order_summary. One query per idea means one place to fix a bug.
 *
 * A summary is the context-friendly way to answer "how are sales doing?": at most `limit` rows (or
 * 60 months), never the orders themselves. For individual orders the model uses list_orders.
 */

const BY = { month: "monthly_revenue", product: "top_products", customer: "top_customers" } as const satisfies Record<
  string,
  QuestionName
>;
type By = keyof typeof BY;

export const GetSalesSummaryInput = z.object({
  by: z
    .enum(Object.keys(BY) as [By, ...By[]])
    .describe("How to group the totals: month (oldest first), product or customer (largest revenue first)."),
  from: z.iso.date().optional().describe("Optional. The first order date to include, as YYYY-MM-DD."),
  to: z.iso.date().optional().describe("Optional. The last order date to include, as YYYY-MM-DD."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe("For by product or customer: how many to return, 1 to 50, default 10. By month returns every month in the period."),
});
export type GetSalesSummaryArgs = z.infer<typeof GetSalesSummaryInput>;

const Totals = z.object({
  orders: z.number().int(),
  customers: z.number().int(),
  units: z.number().int(),
  revenue: z.string(),
  average_order_value: z.string().nullable(),
});

export const GetSalesSummaryOutput = z.object({
  by: z.enum(Object.keys(BY) as [By, ...By[]]),
  period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
  columns: z.array(z.string()),
  groups: z.array(z.record(z.string(), Cell)).describe("One row per month, product or customer. Money is text with two decimals."),
  totals: Totals.describe("The whole period, for the company: every order, not only the groups shown."),
});
export type GetSalesSummaryResult = z.infer<typeof GetSalesSummaryOutput>;

/** The queries behind get_sales_summary, for one company. Kept apart so the tests can run them directly. */
export async function salesSummary(db: Db, orgId: string, args: GetSalesSummaryArgs): Promise<GetSalesSummaryResult> {
  const question = QUESTIONS[BY[args.by]];
  const values: unknown[] = [orgId, args.from ?? null, args.to ?? null];
  const groups = await db.query<Row>(question.sql, question.usesLimit ? [...values, args.limit] : values);
  const [totals] = await db.query<z.infer<typeof Totals>>(
    `SELECT orders, customers, units, revenue::text AS revenue, average_order_value::text AS average_order_value
       FROM (${QUESTIONS.order_summary.sql}) AS summary`,
    values,
  );
  return {
    by: args.by,
    period: { from: args.from ?? null, to: args.to ?? null },
    columns: [...question.columns],
    groups,
    totals: totals ?? { orders: 0, customers: 0, units: 0, revenue: "0.00", average_order_value: null },
  };
}

export function registerGetSalesSummary(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "get_sales_summary",
    {
      title: "Sales summary",
      description:
        "Totals for the signed-in user's company's sales, grouped by month, product or customer, plus the " +
        "grand total (orders, customers, units, revenue, average order value) for the period. Use it for " +
        "\"how are sales doing\", trends over time, and best products or customers. Narrow it with from and " +
        "to. For individual orders use list_orders; for other fixed questions (unsold products, price " +
        "history, revenue by city) use answer_business_question.",
      inputSchema: GetSalesSummaryInput,
      outputSchema: GetSalesSummaryOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      if (args.from !== undefined && args.to !== undefined && args.from > args.to) {
        return toolError(`The period is empty: from (${args.from}) is after to (${args.to}). Swap them, then try again.`);
      }
      let result: GetSalesSummaryResult;
      try {
        result = await forTenant(tenant, (db) => salesSummary(db, tenant.orgId, args));
      } catch (error) {
        return databaseFailure("get_sales_summary", error, "Try the same summary once more in a moment.");
      }

      const t = result.totals;
      const period = args.from || args.to ? ` from ${args.from ?? "the start"} to ${args.to ?? "the latest order"}` : "";
      const text = [
        `Sales by ${args.by}${period}.`,
        markdownTable(result.columns, result.groups),
        t.orders === 0
          ? "No orders in this period."
          : `Totals: ${t.orders} orders from ${t.customers} customers, ${t.units} units, revenue ${t.revenue}, average order ${t.average_order_value}.`,
      ].join("\n\n");
      return { content: [{ type: "text", text }], structuredContent: result };
    },
  );
}
