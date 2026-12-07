import { McpServer } from "@modelcontextprotocol/server";
import type { Identity } from "./auth/identity";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerListCompanyMembers } from "./tools/list-company-members";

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
 */
export function createServer(identity: Identity): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "0.1.0",
  });

  // Sales data: for every member of the company.
  registerDescribeSchema(server, identity);
  registerAnswerBusinessQuestion(server, identity);
  registerCompareDesigns(server, identity);

  // Admin-only. Registered for everyone, and checked on every call (see the tool for why).
  registerListCompanyMembers(server, identity);

  return server;
}
