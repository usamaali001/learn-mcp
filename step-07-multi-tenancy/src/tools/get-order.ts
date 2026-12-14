import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Db, forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { databaseFailure, toolError } from "./errors";

/**
 * get_order: one order of the signed-in user's company, by its reference (such as SO-1042).
 *
 * This is the tool a "guessed ID" attack aims at: a user of company A asks for an order reference that
 * belongs to company B. Two things stop it, and either one alone would:
 * - the query says WHERE o.org_id = $1, with the company from the verified token;
 * - row-level security, set for this transaction by forTenant(), hides every other company's rows even
 *   if the WHERE clause were removed.
 * test/query-check.test.ts proves the first on its own, and test/tenancy/ the second.
 *
 * The "not found" answer is IDENTICAL for an order that doesn't exist and for another company's order,
 * so the tool can't even be used to learn that a reference exists somewhere else.
 */

export const GetOrderInput = z.object({
  order_ref: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[A-Za-z0-9-]+$/, "An order reference has only letters, digits and dashes, such as SO-1042.")
    .describe("The order's reference, as list_orders shows it, e.g. \"SO-1042\"."),
});

const OrderLine = z.object({
  product: z.string(),
  quantity: z.number().int(),
  unit_price: z.string().describe("The price per unit on this order, as text with two decimals."),
  line_total: z.string(),
});

export const GetOrderOutput = z.object({
  order_ref: z.string(),
  order_date: z.string().describe("YYYY-MM-DD."),
  customer: z.string(),
  city: z.string(),
  lines: z.array(OrderLine),
  total: z.string().describe("The order total, as text with two decimals."),
});
export type OrderDetail = z.infer<typeof GetOrderOutput>;

/** The query, for one company. Exported so the tests can run it with the company check removed. */
export async function getOrder(db: Db, orgId: string, orderRef: string): Promise<OrderDetail | null> {
  const rows = await db.query<{
    order_ref: string;
    order_date: string;
    customer: string;
    city: string;
    product: string;
    quantity: number;
    unit_price: string;
    line_total: string;
  }>(
    `SELECT o.order_ref, o.order_date::text AS order_date, c.name AS customer, c.city,
            p.name AS product, i.quantity, i.unit_price::text AS unit_price, (i.quantity * i.unit_price)::numeric(14,2)::text AS line_total
       FROM public.orders o
       JOIN public.customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       JOIN public.products p    ON p.org_id = o.org_id AND p.product_id = i.product_id
      WHERE o.org_id = $1 AND upper(o.order_ref) = upper($2)
      ORDER BY p.name`,
    [orgId, orderRef],
  );
  const first = rows[0];
  if (!first) return null;
  const total = rows.reduce((sum, row) => sum + Math.round(Number(row.line_total) * 100), 0);
  return {
    order_ref: first.order_ref,
    order_date: first.order_date,
    customer: first.customer,
    city: first.city,
    lines: rows.map(({ product, quantity, unit_price, line_total }) => ({ product, quantity, unit_price, line_total })),
    total: (total / 100).toFixed(2),
  };
}

export function notFound(orderRef: string): ReturnType<typeof toolError> {
  return toolError(
    `No order ${orderRef} was found in your company. Check the reference with list_orders. ` +
      "Orders of other companies are never shown.",
  );
}

export function registerGetOrder(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "get_order",
    {
      title: "Get one order",
      description:
        "Shows one order of the signed-in user's company by its reference (e.g. SO-1042): date, customer, city, " +
        "each product with quantity and price, and the total. Use it when the user names a specific order. " +
        "To find a reference, use list_orders first.",
      inputSchema: GetOrderInput,
      outputSchema: GetOrderOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ order_ref }) => {
      let order: OrderDetail | null;
      try {
        order = await forTenant(tenant, (db) => getOrder(db, tenant.orgId, order_ref));
      } catch (error) {
        return databaseFailure("get_order", error, "Try again in a moment.");
      }
      if (!order) return notFound(order_ref);
      const lines = order.lines.map((line) => `- ${line.product}: ${line.quantity} × ${line.unit_price} = ${line.line_total}`);
      return {
        content: [
          {
            type: "text",
            text: `Order ${order.order_ref}, ${order.order_date}, ${order.customer} (${order.city}):\n${lines.join("\n")}\nTotal: ${order.total}`,
          },
        ],
        structuredContent: order,
      };
    },
  );
}
