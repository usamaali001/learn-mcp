import { createMcpHandler } from "agents/mcp/server";
import type { Identity } from "./auth/identity";
import { createServer } from "./server";

/**
 * Built ONCE, when the Worker isolate starts. The handler holds no request data: on every request it
 * calls the factory below to build a fresh McpServer. We pass a factory, never a server instance.
 *
 * Who is calling arrives through `authInfo`, which src/index.ts passes in only AFTER the token has been
 * verified and the user's membership looked up. The SDK hands it, untouched, to the factory. The
 * identity rides in `authInfo.extra`, the SDK's place for an application's own verified data.
 *
 * `legacy: "reject"` serves only 2026-07-28 traffic. Better Auth's MCP plugin asks for this: the older
 * protocol's sessions don't fit a server where every request carries its own token.
 *
 * The notify control publishes notifications/resources/list_changed to every subscriptions/listen
 * stream open on THIS handler, in THIS isolate (see step 3's NOTES.md for why that's enough for now).
 */
export const mcpHandler = createMcpHandler(
  ({ authInfo }) => {
    const identity = authInfo?.extra?.["identity"] as Identity | undefined;
    // Unreachable through src/index.ts, which always passes an identity. Failing closed here means a
    // future route that forgets to authenticate serves nothing rather than everyone's notes.
    if (!identity) throw new Error("The MCP server was called without a verified identity.");
    return createServer(identity, { notesChanged: () => mcpHandler.notify.resourcesChanged() });
  },
  { route: "/mcp", legacy: "reject" },
);
