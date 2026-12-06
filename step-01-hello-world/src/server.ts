import { McpServer } from "@modelcontextprotocol/server";
import { registerGetTime } from "./tools/get-time";
import { registerGreet } from "./tools/greet";

/**
 * Builds a brand-new MCP server for ONE request.
 *
 * createMcpHandler calls this factory on every request, so each request gets its own
 * McpServer and its own tool registrations. Nothing here may be stored at module level:
 * one Worker isolate serves many requests at once, and anything module-level would be
 * shared between them.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  // Registered fresh on every request, on this request's server only.
  registerGreet(server);
  registerGetTime(server);

  return server;
}
