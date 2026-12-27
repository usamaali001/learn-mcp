import { McpServer } from "@modelcontextprotocol/server";
import type { TenantContext } from "./tenant/context";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompanySettings } from "./tools/company-settings";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerFindProducts } from "./tools/find-products";
import { registerGetOrder } from "./tools/get-order";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerListOrders } from "./tools/list-orders";
import { registerMemberTools } from "./tools/members";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";

/**
 * Builds a brand-new MCP server for ONE request, for ONE signed-in person.
 *
 * createMcpHandler calls this factory on every request, so each request gets its own McpServer and
 * its own registrations. That is what makes it safe to hand the caller's TenantContext to every tool here:
 * the server lives only as long as this one request. Nothing may be stored at module level, because
 * one Worker isolate serves many people's requests at once.
 *
 * The TenantContext was resolved from a verified token in src/index.ts. No tool takes a user or company
 * as an argument.
 *
 * Step 5 replaced step 4's notes (Workers KV) with sales data in Neon Postgres. The three sales tools
 * only read: each runs fixed, parameterized queries in a read-only transaction, scoped to
 * tenant.orgId. None accepts SQL, a company or a user from the model.
 *
 * Step 6 adds production data tools: list_orders (filtered, one page at a time with a cursor) and
 * get_sales_summary (totals by month, product or customer, built on step 5's reviewed queries), and
 * the first write tool, create_order, which saves an order and its lines in one transaction.
 *
 * Step 7 makes the server multi-tenant. The TenantContext (src/tenant/context.ts) now also carries the
 * company's tier and database binding, and every query goes through forTenant(), which routes it to the
 * shared database or the company's dedicated one. No tool knows which. New company tools:
 * list_my_companies, get_company_settings, update_company_settings, invite_member and remove_member,
 * plus get_order, one order by reference.
 *
 * Step 8 adds search by meaning with pgvector, in the same databases and under the same row-level security:
 * search_sales_policy (cites the document and line, or abstains), find_products, and the admin-only
 * add_policy_document. The embeddings come from bge-m3 on Workers AI (src/search/).
 */
export function createServer(tenant: TenantContext): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-08",
    version: "0.1.0",
  });

  // Sales data: for every member of the company.
  registerDescribeSchema(server, tenant);
  registerAnswerBusinessQuestion(server, tenant);
  registerCompareDesigns(server, tenant);
  registerListOrders(server, tenant);
  registerGetOrder(server, tenant);
  registerGetSalesSummary(server, tenant);

  // Search by meaning: the company's own policies and catalog, for every member.
  registerSearchSalesPolicy(server, tenant);
  registerFindProducts(server, tenant);

  // A write tool for every member: like a salesperson entering an order.
  registerCreateOrder(server, tenant);

  // The company itself: which companies am I in, and its settings (any member reads, admins change).
  registerListMyCompanies(server, tenant);
  registerCompanySettings(server, tenant);

  // Admin-only. Registered for everyone, and checked on every call (see list_company_members for why).
  registerListCompanyMembers(server, tenant);
  registerMemberTools(server, tenant);
  registerAddPolicyDocument(server, tenant);

  return server;
}
