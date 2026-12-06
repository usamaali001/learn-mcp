import { type McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import type { Identity } from "../auth/identity";
import { NoteId, getNote, listNotes } from "../notes/store";

/**
 * Every note as a resource at note://{id}.
 *
 * A resource is read, not called: the host app (or the user, by attaching it) decides which notes to
 * pull into the conversation, where a tool would leave that choice to the model. The data is the same
 * KV note the tools use; this is just a second way in.
 */

// resources/list shows the newest notes. A long list is more than a person can pick from in a menu,
// and every entry costs the host something to show, so we cap it. Older notes stay reachable through
// list_notes (paged) or by reading their note://{id} directly.
const RESOURCE_LIST_LIMIT = 100;

const uriFor = (id: string): string => `note://${id}`;

// Every list and read is for the signed-in user only. The note:// URI carries just the note ID; whose
// note it is always comes from the verified token, so a URI copied from someone else finds nothing.
export function registerNoteResources(server: McpServer, identity: Identity): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // Answers resources/list: one entry per note, built from the KV metadata (one KV call in all).
      list: async () => {
        const { notes } = await listNotes(identity, RESOURCE_LIST_LIMIT);
        return {
          resources: notes.map((n) => ({
            uri: uriFor(n.id),
            name: `note-${n.id}`,
            title: `${n.account}: ${n.kind} note, ${n.createdAt.slice(0, 10)}`,
            description: n.preview,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Account note",
      description: "One saved note about a customer account, as plain text, for attaching to a conversation.",
      mimeType: "text/plain",
    },
    // Answers resources/read for note://{id}.
    async (uri, { id }) => {
      // The template fills {id} from the URI; check it the same way the tools check an ID.
      const parsed = NoteId.safeParse(Array.isArray(id) ? id[0] : id);
      if (!parsed.success) {
        throw new ResourceNotFoundError(
          uri.href,
          `${uri.href} is not a note address. Note addresses look like note://8233076421857-4f9c2a1b.`,
        );
      }
      const note = await getNote(identity, parsed.data);
      if (note === null) {
        // Resources have no isError result like tools do: "not found" is a protocol error the
        // client shows, so the message says what to do (refresh the list).
        throw new ResourceNotFoundError(
          uri.href,
          `There is no note at ${uri.href}. It may have been deleted: refresh the resource list.`,
        );
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            // A one-line header, so an attached note still says which account it is about.
            text: `Account note for ${note.account} (${note.kind}, ${note.createdAt.slice(0, 10)}):\n\n${note.text}`,
          },
        ],
      };
    },
  );
}
