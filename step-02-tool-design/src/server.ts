import { McpServer } from "@modelcontextprotocol/server";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

/**
 * Builds a brand-new MCP server for ONE request.
 *
 * createMcpHandler calls this factory on every request, so each request gets its own
 * McpServer and its own tool registrations. Nothing here may be stored at module level:
 * one Worker isolate serves many requests at once, and anything module-level would be
 * shared between them. The notes themselves live in Workers KV (see src/notes/store.ts).
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "0.1.0",
  });

  // One tool per action: reads and writes stay apart, so each can be described and annotated on its own.
  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server);
  registerDeleteNote(server);

  return server;
}
