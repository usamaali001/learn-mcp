import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { Note, NoteId, deleteNote } from "../notes/store";

const DeleteNoteInput = z.object({
  id: NoteId,
});

const DeleteNoteOutput = z.object({
  deleted: Note.describe("The note that was deleted, as it was just before deletion."),
});

export function registerDeleteNote(server: McpServer): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently deletes one account note by its ID. It cannot be undone. Use it only when the user " +
        "asks to delete or remove a note. If it is not clear which note they mean, find it with list_notes " +
        "and check with them first.",
      inputSchema: DeleteNoteInput,
      outputSchema: DeleteNoteOutput,
      // Removes data for good, so hosts should ask the user before calling it.
      // Idempotent: deleting the same ID again changes nothing more (the second call reports "not found").
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const note = await deleteNote(id);
      if (note === null) {
        // A basic not-found result for now; instruction 5 makes the errors more useful.
        return { isError: true, content: [{ type: "text", text: `No note found with ID ${id}.` }] };
      }
      return {
        content: [{ type: "text", text: `Deleted the ${note.kind} note for ${note.account} (ID ${note.id}).` }],
        structuredContent: { deleted: note },
      };
    },
  );
}
