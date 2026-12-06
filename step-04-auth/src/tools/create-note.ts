import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "../auth/identity";
import { Note, NoteAccount, NoteKind, NoteText, createNote } from "../notes/store";
import type { ServerHooks } from "../server";
import { storeFailure } from "./errors";

const CreateNoteInput = z.object({
  account: NoteAccount,
  kind: NoteKind.default("other"),
  text: NoteText,
});

export function registerCreateNote(server: McpServer, identity: Identity, hooks: ServerHooks): void {
  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        "Saves a new note about a customer account, for example after a sales call or meeting " +
        '("Called Ali at Karachi Foods, he wants a price list on Friday"). Returns the new note\'s ID. ' +
        "Each call saves one separate note. To read notes that already exist, use list_notes or get_note.",
      inputSchema: CreateNoteInput,
      // Returns the saved note, including the new ID the model needs for any follow-up call.
      outputSchema: Note,
      // Writes to KV, but only adds a new note: it never changes or removes an existing one.
      // Not idempotent: calling it twice saves two notes.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ account, kind, text }) => {
      let note: Note;
      try {
        // Saved under the caller's company and user, taken from the verified token.
        note = await createNote(identity, { account, kind, text });
      } catch (error) {
        // create_note is not idempotent, so a blind retry could save the note twice.
        return storeFailure(
          "create_note",
          error,
          "The note may or may not have been saved: call list_notes to check before trying again, so it is not saved twice.",
        );
      }
      // A new note is a new note://{id} resource, so tell listening clients the list changed.
      hooks.notesChanged();
      return {
        content: [
          { type: "text", text: `Saved a note for ${note.account} (kind: ${note.kind}). Note ID: ${note.id}` },
        ],
        structuredContent: note,
      };
    },
  );
}
