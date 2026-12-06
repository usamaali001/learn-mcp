import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Built ONCE, when the Worker isolate starts. The handler holds no request data:
// on every request it calls createServer() to build a fresh McpServer.
// We pass the factory itself, never a server instance.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

// Cloudflare's docs say not to export the handler directly as the default export,
// so we wrap it in an ordinary fetch handler.
export default {
  fetch(request, env, ctx) {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
