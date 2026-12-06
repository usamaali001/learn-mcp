import { McpServer } from "@modelcontextprotocol/server";
import type { Identity } from "./auth/identity";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";

/** What the server can tell the outside world about. Supplied by src/handler.ts. */
export interface ServerHooks {
  /** Call after a note is created or deleted, so listening clients refresh their resource list. */
  notesChanged: () => void;
}

/**
 * Builds a brand-new MCP server for ONE request, for ONE signed-in person.
 *
 * createMcpHandler calls this factory on every request, so each request gets its own McpServer and
 * its own registrations. That is what makes it safe to hand the caller's Identity to every tool,
 * resource and prompt here: the server lives only as long as this one request. Nothing may be stored
 * at module level, because one Worker isolate serves many people's requests at once.
 *
 * The Identity was resolved from a verified token in src/index.ts. No tool takes a user or company
 * as an argument.
 */
export function createServer(identity: Identity, hooks: ServerHooks): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "0.1.0",
  });

  // Tools. One per action: reads and writes stay apart, so each can be described and annotated on its own.
  registerListNotes(server, identity);
  registerGetNote(server, identity);
  registerCreateNote(server, identity, hooks);
  registerDeleteNote(server, identity, hooks);
  // Admin-only. Registered for everyone, and checked on every call (see the tool for why).
  registerListCompanyMembers(server, identity);

  // Resources: every one of the caller's notes at note://{id}.
  registerNoteResources(server, identity);

  // Prompts: one ready-made task a person can pick. It reads no data, so it needs no identity.
  registerSummarizeNotes(server);

  return server;
}
