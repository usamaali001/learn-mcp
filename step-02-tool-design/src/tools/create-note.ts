import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NoteAccount, NoteKind, NoteText, createNote } from "../notes/store";

const CreateNoteInput = z.object({
  account: NoteAccount,
  kind: NoteKind.default("other"),
  text: NoteText,
});

export function registerCreateNote(server: McpServer): void {
  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        "Saves a new note about a customer account, for example after a sales call or meeting " +
        '("Called Ali at Karachi Foods, he wants a price list on Friday"). Returns the new note\'s ID. ' +
        "Each call saves one separate note. To read notes that already exist, use list_notes or get_note.",
      inputSchema: CreateNoteInput,
    },
    async ({ account, kind, text }) => {
      const note = await createNote({ account, kind, text });
      return {
        content: [
          { type: "text", text: `Saved a ${note.kind} note for ${note.account}. Note ID: ${note.id}` },
        ],
      };
    },
  );
}
