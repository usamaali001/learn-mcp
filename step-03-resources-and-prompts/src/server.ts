import { McpServer } from "@modelcontextprotocol/server";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

/** What the server can tell the outside world about. Supplied by src/index.ts. */
export interface ServerHooks {
  /** Call after a note is created or deleted, so listening clients refresh their resource list. */
  notesChanged: () => void;
}

/**
 * Builds a brand-new MCP server for ONE request.
 *
 * createMcpHandler calls this factory on every request, so each request gets its own
 * McpServer and its own registrations. Nothing here may be stored at module level:
 * one Worker isolate serves many requests at once, and anything module-level would be
 * shared between them. The notes themselves live in Workers KV (see src/notes/store.ts).
 *
 * The same notes are reachable three ways, one per MCP primitive:
 * - tools (the MODEL decides when to call them),
 * - resources at note://{id} (the APP or USER decides what to attach),
 * - the summarize_notes prompt (the USER picks it to start a task).
 */
export function createServer(hooks: ServerHooks): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "0.1.0",
  });

  // Tools. One per action: reads and writes stay apart, so each can be described and annotated on its own.
  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server, hooks);
  registerDeleteNote(server, hooks);

  // Resources: every note at note://{id}.
  registerNoteResources(server);

  // Prompts: one ready-made task a person can pick.
  registerSummarizeNotes(server);

  return server;
}
