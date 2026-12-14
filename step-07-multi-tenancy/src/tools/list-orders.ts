import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { type Db, forTenant } from "../db/client";
import { databaseFailure, toolError } from "./errors";
import { markdownTable } from "./format";

/**
 * list_orders: the company's orders, newest first, one page at a time.
 *
 * WHY PAGES: a company can have thousands of orders. Returning them all would overflow the model's
 * context (and cost a lot), so each call returns at most `page_size` orders plus a `next_cursor`. The
 * model passes that cursor back to get the next page, and stops when it is null.
 *
 * WHY A CURSOR, NOT A PAGE NUMBER ("keyset pagination"): the cursor remembers the last order shown
 * (its date and id), and the next page starts strictly after it. With OFFSET, a new order arriving
 * between two calls would shift every row by one, so the model would see one order twice or miss one.
 * Keyset pages also stay fast deep into the list, because Postgres doesn't count past skipped rows.
 *
 * The cursor also records the filters it was made with. Reusing it with different filters would start
 * a new search from the middle, so that is refused with a message that says what to do.
 */

const PAGE_SIZE_DEFAULT = 20;
const PAGE_SIZE_MAX = 50;

const isoDate = z.iso.date();

export const ListOrdersInput = z.object({
  from: isoDate.optional().describe("Optional. Only orders on or after this date, as YYYY-MM-DD."),
  to: isoDate.optional().describe("Optional. Only orders on or before this date, as YYYY-MM-DD."),
  customer: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("Optional. Only orders from customers whose name contains this text (case doesn't matter), e.g. \"karachi\"."),
  product: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("Optional. Only orders that include a product whose name contains this text, e.g. \"basmati\"."),
  page_size: z
    .number()
    .int()
    .min(1)
    .max(PAGE_SIZE_MAX)
    .default(PAGE_SIZE_DEFAULT)
    .describe(`How many orders per page, 1 to ${PAGE_SIZE_MAX}. Default ${PAGE_SIZE_DEFAULT}.`),
  cursor: z
    .string()
    .max(1000)
    .optional()
    .describe("Leave out for the first page. For the next page, pass next_cursor from the previous result, with the same filters."),
});
export type ListOrdersArgs = z.infer<typeof ListOrdersInput>;

const Order = z.object({
  order_ref: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string().describe("The customer's current city."),
  products: z.string().describe("The products on the order, comma-separated."),
  lines: z.number().int(),
  units: z.number().int(),
  total: z.string().describe("The order total, as text with two decimals."),
});

export const ListOrdersOutput = z.object({
  orders: z.array(Order).describe("This page of orders, newest first."),
  total_matching: z.number().int().describe("How many orders match the filters, across all pages."),
  next_cursor: z.string().nullable().describe("Pass this as cursor to get the next page. null when this is the last page."),
});
export type ListOrdersResult = z.infer<typeof ListOrdersOutput>;

/** What a cursor holds: where the last page ended, and the filters it belongs to. */
const CursorContent = z.object({
  after: z.object({ date: isoDate, id: z.number().int().positive() }),
  filters: z.array(z.string().nullable()).length(4),
});

function filtersOf(args: ListOrdersArgs): (string | null)[] {
  return [args.from ?? null, args.to ?? null, args.customer?.toLowerCase() ?? null, args.product?.toLowerCase() ?? null];
}

function encodeCursor(content: z.infer<typeof CursorContent>): string {
  return btoa(JSON.stringify(content)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): z.infer<typeof CursorContent> | null {
  try {
    const json = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    const parsed = CursorContent.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** "50%_off" must match those characters literally, not as LIKE wildcards. */
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

/** The orders that match, for one company. Shared by the page query and the count query. */
const MATCHING = `
  FROM public.orders o
  JOIN public.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
 WHERE o.org_id = $1
   AND ($2::date IS NULL OR o.order_date >= $2::date)
   AND ($3::date IS NULL OR o.order_date <= $3::date)
   AND ($4::text IS NULL OR c.name ILIKE $4)
   AND ($5::text IS NULL OR EXISTS (
         SELECT 1 FROM public.order_items fi
           JOIN public.products fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
          WHERE fi.org_id = $1 AND fi.order_id = o.order_id AND fp.name ILIKE $5))`;

export class BadCursorError extends Error {}

/**
 * The query behind list_orders, for one company. Kept apart from the tool's registration so the tests
 * can run it directly (test/query-check.test.ts runs it as a role that skips row-level security, to
 * check that the query itself never reaches another company's rows).
 */
export async function listOrders(db: Db, orgId: string, args: ListOrdersArgs): Promise<ListOrdersResult> {
  const filters = filtersOf(args);
  let after: { date: string; id: number } | null = null;
  if (args.cursor !== undefined) {
    const decoded = decodeCursor(args.cursor);
    if (!decoded) throw new BadCursorError("That cursor isn't one this tool made. Start again without a cursor.");
    if (JSON.stringify(decoded.filters) !== JSON.stringify(filters)) {
      throw new BadCursorError(
        "That cursor belongs to a search with different filters. Use the same filters as the page it came from, or start again without a cursor.",
      );
    }
    after = decoded.after;
  }

  const filterValues = [
    orgId,
    args.from ?? null,
    args.to ?? null,
    args.customer ? likePattern(args.customer) : null,
    args.product ? likePattern(args.product) : null,
  ];

  // The page: one more order than page_size, so we know whether a next page exists. The filters pick
  // ORDERS first (in the WITH), and only then are their lines joined in, so LIMIT counts orders, not lines.
  const page = await db.query<{
    order_id: number;
    order_ref: string;
    order_date: string;
    customer: string;
    city: string;
    products: string;
    lines: number;
    units: number;
    total: string;
  }>(
    `WITH page AS (
       SELECT o.order_id, o.order_ref, o.order_date, c.name AS customer, c.city
       ${MATCHING}
          AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
        ORDER BY o.order_date DESC, o.order_id DESC
        LIMIT $8
     )
     SELECT page.order_id, page.order_ref, page.order_date, page.customer, page.city,
            string_agg(p.name, ', ' ORDER BY p.name) AS products,
            count(*)::int AS lines, sum(i.quantity)::int AS units, sum(i.quantity * i.unit_price) AS total
       FROM page
       JOIN public.order_items i ON i.org_id = $1 AND i.order_id = page.order_id
       JOIN public.products p    ON p.org_id = $1 AND p.product_id = i.product_id
      GROUP BY page.order_id, page.order_ref, page.order_date, page.customer, page.city
      ORDER BY page.order_date DESC, page.order_id DESC`,
    [...filterValues, after?.date ?? null, after?.id ?? null, args.page_size + 1],
  );
  const [count] = await db.query<{ n: number }>(`SELECT count(*)::int AS n ${MATCHING}`, filterValues);

  const hasMore = page.length > args.page_size;
  const shown = page.slice(0, args.page_size);
  const last = shown.at(-1);
  return {
    orders: shown.map(({ order_id: _id, ...order }) => order),
    total_matching: count?.n ?? 0,
    next_cursor: hasMore && last ? encodeCursor({ after: { date: last.order_date, id: last.order_id }, filters }) : null,
  };
}

export function registerListOrders(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists the signed-in user's company's orders, newest first, one page at a time, with each order's " +
        "customer, products, number of lines and total. Filter by date range, customer name or product name. " +
        "Use it when the user wants to see or browse individual orders. If next_cursor is not null there are " +
        "more: call again with the same filters and cursor set to next_cursor, only if the user needs more. " +
        "For totals by month, product or customer use get_sales_summary instead.",
      inputSchema: ListOrdersInput,
      outputSchema: ListOrdersOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      if (args.from !== undefined && args.to !== undefined && args.from > args.to) {
        return toolError(`The period is empty: from (${args.from}) is after to (${args.to}). Swap them, then try again.`);
      }
      let result: ListOrdersResult;
      try {
        result = await forTenant(tenant, (db) => listOrders(db, tenant.orgId, args));
      } catch (error) {
        if (error instanceof BadCursorError) return toolError(error.message);
        return databaseFailure("list_orders", error, "Try the same page once more in a moment.");
      }

      const heading =
        result.total_matching === 0
          ? "No orders match these filters."
          : `${result.orders.length} of ${result.total_matching} matching order(s), newest first.` +
            (result.next_cursor ? " More pages follow: call again with cursor = next_cursor." : " This is the last page.");
      const table = markdownTable(
        ["order_ref", "order_date", "customer", "city", "products", "lines", "units", "total"],
        result.orders,
      );
      const cursorLine = result.next_cursor ? `next_cursor: ${result.next_cursor}` : "next_cursor: null";
      return {
        content: [{ type: "text", text: [heading, table, cursorLine].join("\n\n") }],
        structuredContent: result,
      };
    },
  );
}
