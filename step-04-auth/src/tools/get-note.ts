import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "../auth/identity";
import { Note, NoteId, getNote } from "../notes/store";
import { noteNotFound, storeFailure } from "./errors";

const GetNoteInput = z.object({
  id: NoteId,
});

export function registerGetNote(server: McpServer, identity: Identity): void {
  server.registerTool(
    "get_note",
    {
      title: "Read an account note",
      description:
        "Gets one account note in full (account, kind, full text and date) by its ID. " +
        "Use it when the user wants the whole of a note that list_notes showed only the start of. " +
        "If you don't have the ID, find the note with list_notes first.",
      inputSchema: GetNoteInput,
      // The stored note's own schema is the output schema, so the shape is defined once.
      outputSchema: Note,
      // Only reads KV.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        // Looks only among the caller's own notes, so another user's note ID finds nothing.
        note = await getNote(identity, id);
      } catch (error) {
        return storeFailure("get_note", error, "Try the same call again in a moment.");
      }
      if (note === null) return noteNotFound(id);
      return {
        // The note's text stays in the summary: a note is short, and some hosts show the model only text.
        content: [
          {
            type: "text",
            text: `${note.kind} note for ${note.account}, created ${note.createdAt} (ID ${note.id}):\n${note.text}`,
          },
        ],
        structuredContent: note,
      };
    },
  );
}
