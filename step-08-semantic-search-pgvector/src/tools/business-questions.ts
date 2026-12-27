/**
 * The ten business questions answer_business_question can answer.
 *
 * Each one is a FIXED, parameterized query written here, in the code. The model only picks a question
 * by name and may narrow it with a date range and a limit; it never sends SQL. So the model can't
 * read a table we didn't mean to expose, can't write, and can't reach another company's rows.
 *
 * Every query takes the same parameters:
 *   $1  the company (org_id), always from the verified token, never from the model
 *   $2  the first order date to include, or NULL for "from the start"
 *   $3  the last order date to include, or NULL for "up to today"
 *   $4  how many rows to return (only the questions with usesLimit)
 *
 * The other questions end in a fixed LIMIT, so no answer can grow without bound: the whole answer goes
 * into the tool's text for the model (see format.ts).
 *
 * Every table in every query is filtered by org_id = $1, including the ones we join to. The keys
 * already stop an order from pointing at another company's product (migration 0004), and repeating
 * the filter costs nothing and keeps each query safe on its own.
 */

/** The order lines of the company in the period, with the money each line made. */
const LINES = `
WITH lines AS (
  SELECT o.order_id, o.order_ref, o.order_date, o.customer_id,
         i.product_id, i.quantity, i.unit_price, i.quantity * i.unit_price AS amount
    FROM public.orders o
    JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
   WHERE o.org_id = $1
     AND ($2::date IS NULL OR o.order_date >= $2::date)
     AND ($3::date IS NULL OR o.order_date <= $3::date)
)`;

export interface BusinessQuestion {
  /** One line for the model and the user: what the question answers. */
  description: string;
  /** The column names, in order, so even an empty answer has a header. */
  columns: string[];
  sql: string;
  /** Whether the query uses $4, the row limit. */
  usesLimit: boolean;
}

export const QUESTIONS = {
  monthly_revenue: {
    description: "Revenue and number of orders for each month, oldest first.",
    columns: ["month", "orders", "revenue"],
    usesLimit: false,
    sql: `${LINES}
      SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
             count(DISTINCT order_id)::int AS orders,
             sum(amount) AS revenue
        FROM lines GROUP BY 1 ORDER BY 1 LIMIT 60`,
  },
  top_products: {
    description: "The best-selling products by revenue, with units sold.",
    columns: ["product", "units", "revenue"],
    usesLimit: true,
    sql: `${LINES}
      SELECT p.name AS product, sum(l.quantity)::int AS units, sum(l.amount) AS revenue
        FROM lines l
        JOIN public.products p ON p.org_id = $1 AND p.product_id = l.product_id
       GROUP BY p.name ORDER BY revenue DESC, product LIMIT $4`,
  },
  top_customers: {
    description: "The customers who spent the most, with their city and number of orders.",
    columns: ["customer", "city", "orders", "revenue"],
    usesLimit: true,
    sql: `${LINES}
      SELECT c.name AS customer, c.city, count(DISTINCT l.order_id)::int AS orders, sum(l.amount) AS revenue
        FROM lines l
        JOIN public.customers c ON c.org_id = $1 AND c.customer_id = l.customer_id
       GROUP BY c.name, c.city ORDER BY revenue DESC, customer LIMIT $4`,
  },
  revenue_by_category: {
    description: "Revenue and units for each product category, largest first.",
    columns: ["category", "units", "revenue"],
    usesLimit: false,
    sql: `${LINES}
      SELECT cat.name AS category, sum(l.quantity)::int AS units, sum(l.amount) AS revenue
        FROM lines l
        JOIN public.products p     ON p.org_id = $1 AND p.product_id = l.product_id
        JOIN public.categories cat ON cat.org_id = $1 AND cat.category_id = p.category_id
       GROUP BY cat.name ORDER BY revenue DESC, category LIMIT 50`,
  },
  revenue_by_city: {
    description: "Revenue, customers and orders for each customer city (the customer's current city), largest first.",
    columns: ["city", "customers", "orders", "revenue"],
    usesLimit: false,
    sql: `${LINES}
      SELECT c.city, count(DISTINCT c.customer_id)::int AS customers,
             count(DISTINCT l.order_id)::int AS orders, sum(l.amount) AS revenue
        FROM lines l
        JOIN public.customers c ON c.org_id = $1 AND c.customer_id = l.customer_id
       GROUP BY c.city ORDER BY revenue DESC, city LIMIT 50`,
  },
  order_summary: {
    description: "One row of totals: orders, customers, units, revenue, average order value, first and last order date.",
    columns: ["orders", "customers", "units", "revenue", "average_order_value", "first_order", "last_order"],
    usesLimit: false,
    sql: `${LINES}
      SELECT count(DISTINCT order_id)::int AS orders,
             count(DISTINCT customer_id)::int AS customers,
             coalesce(sum(quantity), 0)::int AS units,
             coalesce(sum(amount), 0) AS revenue,
             round(coalesce(sum(amount), 0) / nullif(count(DISTINCT order_id), 0), 2) AS average_order_value,
             min(order_date) AS first_order,
             max(order_date) AS last_order
        FROM lines`,
  },
  recent_orders: {
    description: "The latest orders, newest first, with customer, number of lines and order total.",
    columns: ["order_ref", "order_date", "customer", "lines", "total"],
    usesLimit: true,
    sql: `${LINES}
      SELECT l.order_ref, l.order_date, c.name AS customer, count(*)::int AS lines, sum(l.amount) AS total
        FROM lines l
        JOIN public.customers c ON c.org_id = $1 AND c.customer_id = l.customer_id
       GROUP BY l.order_ref, l.order_date, c.name
       ORDER BY l.order_date DESC, l.order_ref DESC LIMIT $4`,
  },
  largest_orders: {
    description: "The orders with the highest totals, largest first.",
    columns: ["order_ref", "order_date", "customer", "lines", "total"],
    usesLimit: true,
    sql: `${LINES}
      SELECT l.order_ref, l.order_date, c.name AS customer, count(*)::int AS lines, sum(l.amount) AS total
        FROM lines l
        JOIN public.customers c ON c.org_id = $1 AND c.customer_id = l.customer_id
       GROUP BY l.order_ref, l.order_date, c.name
       ORDER BY total DESC, l.order_ref LIMIT $4`,
  },
  unsold_products: {
    description: "Products in the catalog that had no sales in the period (for example, new products).",
    columns: ["product", "category", "list_price"],
    usesLimit: false,
    sql: `${LINES}
      SELECT p.name AS product, cat.name AS category, p.list_price
        FROM public.products p
        JOIN public.categories cat ON cat.org_id = $1 AND cat.category_id = p.category_id
       WHERE p.org_id = $1
         AND NOT EXISTS (SELECT 1 FROM lines l WHERE l.product_id = p.product_id)
       ORDER BY p.name LIMIT 50`,
  },
  price_history: {
    description:
      "For each product, every price it was sold at, with today's list price and when each price was first and last used.",
    columns: ["product", "sold_at", "list_price", "lines", "first_sold", "last_sold"],
    usesLimit: false,
    sql: `${LINES}
      SELECT p.name AS product, l.unit_price AS sold_at, p.list_price, count(*)::int AS lines,
             min(l.order_date) AS first_sold, max(l.order_date) AS last_sold
        FROM lines l
        JOIN public.products p ON p.org_id = $1 AND p.product_id = l.product_id
       GROUP BY p.name, l.unit_price, p.list_price
       ORDER BY p.name, first_sold LIMIT 100`,
  },
} as const satisfies Record<string, BusinessQuestion>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];
