import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listNotes } from "../notes/store";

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

export function registerListNotes(server: McpServer): void {
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "Lists the saved account notes a page at a time, newest first within each page. Each note comes back " +
        "as a short summary: its ID, the customer account, the kind, the date and the first 80 characters. " +
        "Use it when the user asks what notes there are, or to find a note's ID. For a note's full text, " +
        "use get_note. If the result ends with a next cursor, there are more notes.",
      inputSchema: ListNotesInput,
    },
    async ({ limit, cursor }) => {
      const { notes, nextCursor } = await listNotes(limit, cursor);
      if (notes.length === 0) {
        return { content: [{ type: "text", text: cursor ? "No more notes." : "There are no notes yet." }] };
      }
      const lines = notes.map(
        (n) => `- ${n.id}: ${n.account} (${n.kind}, ${n.createdAt.slice(0, 10)}): ${n.preview}`,
      );
      const more = nextCursor ? `\nMore notes are available. Next cursor: ${nextCursor}` : "";
      return {
        content: [{ type: "text", text: `${notes.length} note(s):\n${lines.join("\n")}${more}` }],
      };
    },
  );
}
