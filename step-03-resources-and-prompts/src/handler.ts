import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Built ONCE, when the Worker isolate starts. The handler holds no request data:
// on every request it calls the factory below to build a fresh McpServer.
// We pass a factory, never a server instance.
//
// The factory hands each server a way to say "the notes changed". It publishes a
// notifications/resources/list_changed event through the handler's notify controls, and the handler
// delivers it to every subscriptions/listen stream that is open on THIS handler, in THIS isolate.
// (The arrow function runs per request, long after mcpHandler has been assigned.)
//
// It lives in its own module so the tests can watch the handler's event bus.
export const mcpHandler = createMcpHandler(
  () => createServer({ notesChanged: () => mcpHandler.notify.resourcesChanged() }),
  { route: "/mcp" },
);
