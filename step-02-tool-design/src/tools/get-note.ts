import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NoteId, getNote } from "../notes/store";

const GetNoteInput = z.object({
  id: NoteId,
});

export function registerGetNote(server: McpServer): void {
  server.registerTool(
    "get_note",
    {
      title: "Read an account note",
      description:
        "Gets one account note in full (account, kind, full text and date) by its ID. " +
        "Use it when the user wants the whole of a note that list_notes showed only the start of. " +
        "If you don't have the ID, find the note with list_notes first.",
      inputSchema: GetNoteInput,
    },
    async ({ id }) => {
      const note = await getNote(id);
      if (note === null) {
        // A basic not-found result for now; instruction 5 makes the errors more useful.
        return { isError: true, content: [{ type: "text", text: `No note found with ID ${id}.` }] };
      }
      return {
        content: [
          {
            type: "text",
            text: `${note.kind} note for ${note.account}, created ${note.createdAt} (ID ${note.id}):\n${note.text}`,
          },
        ],
      };
    },
  );
}
