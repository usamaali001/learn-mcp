import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { type Db, forTenant } from "../db/client";
import { databaseFailure, toolError } from "./errors";
import { markdownTable } from "./format";

/**
 * create_order: records a new sales order for one of the company's customers.
 *
 * ONE TRANSACTION. The order row and its order_items rows are written together inside one forTenant(..., { write: true }) transaction. If
 * anything fails part-way (a product that doesn't exist, a constraint, a dropped connection), ROLLBACK
 * undoes all of it, so the database never holds an order with no lines or only some of its lines.
 *
 * THE PRICE IS COPIED, NOT TRUSTED. The model sends product names and quantities, never prices. Each
 * line's unit_price is copied from the product's list_price inside the INSERT itself, as step 5
 * designed: the line keeps the price it was sold at even if the list price changes later.
 *
 * ONLY THE CALLER'S COMPANY. The customer and products are looked up with org_id = the signed-in
 * company, so a name or email from another company is simply "not found": the same message as a name
 * that exists nowhere, so the tool can't be used to learn what another company sells.
 *
 * NOT IDEMPOTENT. Calling it twice creates two orders, so the description tells the model to confirm
 * with the user first and not to retry blindly. (Step 16 adds a proper confirmation step.)
 */

const MAX_ITEMS = 20;

const Item = z.object({
  product: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("The product's exact name as the company lists it, e.g. \"Basmati Rice 5kg\". Case doesn't matter."),
  quantity: z.number().int().min(1).max(1000).describe("How many units, 1 to 1000."),
});

export const CreateOrderInput = z.object({
  customer_email: z
    .email()
    .max(254)
    .describe("The email of an existing customer of the company, e.g. \"orders@lahore-traders.example\"."),
  order_date: z.iso
    .date()
    .optional()
    .describe("Optional. The order date as YYYY-MM-DD, not in the future. Leave out for today (UTC)."),
  items: z
    .array(Item)
    .min(1)
    .max(MAX_ITEMS)
    .refine((items) => new Set(items.map((i) => i.product.toLowerCase())).size === items.length, {
      message: "Each product may appear only once. Add the quantities together into one item instead.",
    })
    .describe(`The order lines: 1 to ${MAX_ITEMS} different products, each with a quantity.`),
});
export type CreateOrderArgs = z.infer<typeof CreateOrderInput>;

const Line = z.object({
  product: z.string(),
  quantity: z.number().int(),
  unit_price: z.string().describe("The product's list price when the order was made, copied onto the line."),
  amount: z.string(),
});

export const CreateOrderOutput = z.object({
  order_ref: z.string().describe("The new order's number, e.g. SO-10151."),
  order_date: z.string(),
  customer: z.object({ name: z.string(), email: z.string(), city: z.string() }),
  lines: z.array(Line),
  units: z.number().int(),
  total: z.string().describe("The order total, as text with two decimals."),
});
export type CreateOrderResult = z.infer<typeof CreateOrderOutput>;

/** A problem with the request itself. The transaction is rolled back and the model gets the message. */
export class OrderRejected extends Error {}

/** The writes behind create_order, for one company. Runs inside the caller's transaction. */
export async function createOrder(db: Db, orgId: string, args: CreateOrderArgs): Promise<CreateOrderResult> {
  // 1. One order at a time per company while we pick the next number. The lock is released at COMMIT
  //    or ROLLBACK, and other companies are never blocked. Without it, two orders made at the same
  //    moment could both pick SO-10151, and the second would fail on UNIQUE (org_id, order_ref).
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('create_order:' || $1, 0))", [orgId]);

  // 2. The customer, in this company only.
  const [customer] = await db.query<{ customer_id: number; name: string; email: string; city: string }>(
    `SELECT customer_id, name, email, city FROM public.customers
      WHERE org_id = $1 AND lower(email) = lower($2)
      ORDER BY (email = $2) DESC, customer_id
      LIMIT 1`,
    [orgId, args.customer_email],
  );
  if (!customer) {
    throw new OrderRejected(
      `No customer in this company has the email ${args.customer_email}. Nothing was saved. ` +
        "Check the email with the user. This tool can't create new customers.",
    );
  }

  // 3. The products, in this company only. Any name not found stops the whole order.
  const names = args.items.map((item) => item.product.toLowerCase());
  const found = await db.query<{ product_id: number; name: string }>(
    `SELECT product_id, name FROM public.products WHERE org_id = $1 AND lower(name) = ANY($2::text[])`,
    [orgId, names],
  );
  const foundNames = new Set(found.map((p) => p.name.toLowerCase()));
  const missing = args.items.filter((item) => !foundNames.has(item.product.toLowerCase())).map((item) => item.product);
  if (missing.length > 0) {
    throw new OrderRejected(
      `This company has no product named ${missing.map((name) => `"${name}"`).join(", ")}. Nothing was saved. ` +
        "Use the exact product names (get_sales_summary by product lists the ones that have sold), then try again.",
    );
  }

  // 4. The next order number, then the order. CURRENT_DATE is the database's day (UTC on Neon).
  const [order] = await db.query<{ order_id: number; order_ref: string; order_date: string }>(
    `INSERT INTO public.orders (org_id, order_ref, order_date, customer_id)
     SELECT $1,
            'SO-' || (coalesce(max(substring(order_ref FROM '^SO-([0-9]+)$')::int), 10000) + 1),
            coalesce($2::date, CURRENT_DATE),
            $3
       FROM public.orders
      WHERE org_id = $1
     RETURNING order_id, order_ref, order_date`,
    [orgId, args.order_date ?? null, customer.customer_id],
  );
  if (!order) throw new Error("INSERT ... RETURNING gave no row");

  // 5. The lines, with unit_price copied from the product's list_price here, in SQL.
  await db.query(
    `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, p.product_id, item.quantity, p.list_price
       FROM unnest($3::text[], $4::int[]) AS item(name, quantity)
       JOIN public.products p ON p.org_id = $1 AND lower(p.name) = item.name`,
    [orgId, order.order_id, names, args.items.map((item) => item.quantity)],
  );

  // 6. Read back what was saved, so the answer shows the stored prices and total.
  const lines = await db.query<{ product: string; quantity: number; unit_price: string; amount: string }>(
    `SELECT p.name AS product, i.quantity, i.unit_price::text AS unit_price,
            (i.quantity * i.unit_price)::numeric(12,2)::text AS amount
       FROM public.order_items i
       JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.org_id = $1 AND i.order_id = $2
      ORDER BY p.name`,
    [orgId, order.order_id],
  );
  const [sum] = await db.query<{ units: number; total: string }>(
    `SELECT sum(quantity)::int AS units, sum(quantity * unit_price)::numeric(12,2)::text AS total
       FROM public.order_items WHERE org_id = $1 AND order_id = $2`,
    [orgId, order.order_id],
  );
  if (lines.length !== args.items.length || !sum) throw new Error("the order's lines were not all saved");

  return {
    order_ref: order.order_ref,
    order_date: order.order_date,
    customer: { name: customer.name, email: customer.email, city: customer.city },
    lines,
    units: sum.units,
    total: sum.total,
  };
}

export function registerCreateOrder(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Records a NEW sales order in the signed-in user's company for an existing customer (by email), " +
        "with 1 to 20 products (by exact name) and quantities. Prices are not an input: each line uses the " +
        "product's current list price. Every call creates another order, so before calling, confirm the " +
        "customer, products and quantities with the user, and don't call again to retry unless the user " +
        "asks: check with list_orders first. Returns the new order number, lines and total.",
      inputSchema: CreateOrderInput,
      outputSchema: CreateOrderOutput,
      // It writes (not read-only), but only adds a row and never changes or deletes one (not
      // destructive). Calling it twice makes two orders (not idempotent). It only touches this
      // server's own database (not open-world).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      const today = new Date().toISOString().slice(0, 10);
      if (args.order_date !== undefined && args.order_date > today) {
        return toolError(`The order date ${args.order_date} is in the future (today is ${today}, UTC). Nothing was saved. Use today or an earlier date.`);
      }
      let order: CreateOrderResult;
      try {
        order = await forTenant(tenant, (db) => createOrder(db, tenant.orgId, args), { write: true });
      } catch (error) {
        if (error instanceof OrderRejected) return toolError(error.message);
        return databaseFailure(
          "create_order",
          error,
          "Nothing was saved. Before trying again, use list_orders to check that the order isn't already there.",
        );
      }

      const text = [
        `Created order ${order.order_ref} on ${order.order_date} for ${order.customer.name} (${order.customer.city}).`,
        markdownTable(["product", "quantity", "unit_price", "amount"], order.lines),
        `Total: ${order.total} for ${order.units} units.`,
      ].join("\n\n");
      return { content: [{ type: "text", text }], structuredContent: order };
    },
  );
}
