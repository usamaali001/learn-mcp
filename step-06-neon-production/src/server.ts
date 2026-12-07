import { McpServer } from "@modelcontextprotocol/server";
import type { Identity } from "./auth/identity";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";

/**
 * Builds a brand-new MCP server for ONE request, for ONE signed-in person.
 *
 * createMcpHandler calls this factory on every request, so each request gets its own McpServer and
 * its own registrations. That is what makes it safe to hand the caller's Identity to every tool here:
 * the server lives only as long as this one request. Nothing may be stored at module level, because
 * one Worker isolate serves many people's requests at once.
 *
 * The Identity was resolved from a verified token in src/index.ts. No tool takes a user or company
 * as an argument.
 *
 * Step 5 replaced step 4's notes (Workers KV) with sales data in Neon Postgres. The three sales tools
 * only read: each runs fixed, parameterized queries in a read-only transaction, scoped to
 * identity.orgId. None accepts SQL, a company or a user from the model.
 *
 * Step 6 adds production data tools: list_orders (filtered, one page at a time with a cursor) and
 * get_sales_summary (totals by month, product or customer, built on step 5's reviewed queries), and
 * the first write tool, create_order, which saves an order and its lines in one transaction.
 */
export function createServer(identity: Identity): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.1.0",
  });

  // Sales data: for every member of the company.
  registerDescribeSchema(server, identity);
  registerAnswerBusinessQuestion(server, identity);
  registerCompareDesigns(server, identity);
  registerListOrders(server, identity);
  registerGetSalesSummary(server, identity);

  // The one write tool: for every member of the company, like a salesperson entering an order.
  registerCreateOrder(server, identity);

  // Admin-only. Registered for everyone, and checked on every call (see the tool for why).
  registerListCompanyMembers(server, identity);

  return server;
}
