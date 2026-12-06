import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "../auth/identity";
import { Note, NoteId, deleteNote } from "../notes/store";
import type { ServerHooks } from "../server";
import { noteNotFound, storeFailure } from "./errors";

const DeleteNoteInput = z.object({
  id: NoteId,
});

const DeleteNoteOutput = z.object({
  deleted: Note.describe("The note that was deleted, as it was just before deletion."),
});

export function registerDeleteNote(server: McpServer, identity: Identity, hooks: ServerHooks): void {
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
      let note: Note | null;
      try {
        // Can only reach the caller's own notes: another user's note ID reports "not found".
        note = await deleteNote(identity, id);
      } catch (error) {
        return storeFailure(
          "delete_note",
          error,
          "Call get_note with the same ID to see whether the note still exists before trying again.",
        );
      }
      if (note === null) return noteNotFound(id);
      // Its note://{id} resource is gone too, so tell listening clients the list changed.
      hooks.notesChanged();
      return {
        content: [{ type: "text", text: `Deleted the ${note.kind} note for ${note.account} (ID ${note.id}).` }],
        structuredContent: { deleted: note },
      };
    },
  );
}
