import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "../auth/identity";
import { NoteSummary, listNotes } from "../notes/store";
import { invalidCursor, storeFailure } from "./errors";

const ListNotesInput = z.object({
  limit: z
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("How many notes to return in this page, from 1 to 50. Defaults to 20."),
  cursor: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe("Leave it out for the first page. For the next page, pass the nextCursor from the previous result."),
});

const ListNotesOutput = z.object({
  notes: z.array(NoteSummary).describe("This page of notes, newest first."),
  nextCursor: z
    .string()
    .optional()
    .describe("Present only when there are more notes. Pass it as cursor to get the next page."),
});

export function registerListNotes(server: McpServer, identity: Identity): void {
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "Lists the signed-in user's own account notes a page at a time, newest first. Each note comes back " +
        "as a short summary: its ID, the customer account, the kind, the date and the first 80 characters. " +
        "Use it when the user asks what notes there are, or to find a note's ID. For a note's full text, " +
        "use get_note. If the result has a nextCursor, there are more notes.",
      inputSchema: ListNotesInput,
      outputSchema: ListNotesOutput,
      // Only reads KV. Calling it twice with the same arguments changes nothing.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor }) => {
      let output: Awaited<ReturnType<typeof listNotes>>;
      try {
        // Only the caller's own notes: the owner comes from the verified token, not from the model.
        output = await listNotes(identity, limit, cursor);
      } catch (error) {
        // KV rejects a cursor it did not issue or one that has expired. Starting again from the first
        // page is the fix for that, and it is also a safe next step after any other list failure.
        if (cursor !== undefined) {
          console.error("[list_notes] list failed with a cursor", error);
          return invalidCursor();
        }
        return storeFailure("list_notes", error, "Try the same call again in a moment.");
      }
      const { notes, nextCursor } = output;

      // The text is a short, readable version of the same page for the user and for hosts
      // that show only text. Code (and later a widget) reads structuredContent instead.
      let text: string;
      if (notes.length === 0) {
        text = cursor ? "No more notes." : "There are no notes yet.";
      } else {
        const lines = notes.map(
          (n) => `- ${n.id}: ${n.account} (${n.kind}, ${n.createdAt.slice(0, 10)}): ${n.preview}`,
        );
        // The cursor stays in the text too, so a host that shows the model only text can still page.
        const more = nextCursor ? `\nMore notes are available. Next cursor: ${nextCursor}` : "";
        text = `${notes.length} note(s):\n${lines.join("\n")}${more}`;
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: output,
      };
    },
  );
}
