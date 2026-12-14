import { createMcpHandler } from "agents/mcp/server";
import type { TenantContext } from "./tenant/context";
import { createServer } from "./server";

/**
 * Built ONCE, when the Worker isolate starts. The handler holds no request data: on every request it
 * calls the factory below to build a fresh McpServer. We pass a factory, never a server instance.
 *
 * Who is calling arrives through `authInfo`, which src/index.ts passes in only AFTER the token has been
 * verified and the user's membership looked up. The SDK hands it, untouched, to the factory. The
 * tenant rides in `authInfo.extra`, the SDK's place for an application's own verified data.
 *
 * `legacy: "reject"` serves only 2026-07-28 traffic. Better Auth's MCP plugin asks for this: the older
 * protocol's sessions don't fit a server where every request carries its own token.
 */
export const mcpHandler = createMcpHandler(
  ({ authInfo }) => {
    const tenant = authInfo?.extra?.["tenant"] as TenantContext | undefined;
    // Unreachable through src/index.ts, which always passes a tenant. Failing closed here means a
    // future route that forgets to authenticate serves nothing rather than every company's sales.
    if (!tenant) throw new Error("The MCP server was called without a verified tenant.");
    return createServer(tenant);
  },
  { route: "/mcp", legacy: "reject" },
);
