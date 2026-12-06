import { env } from "cloudflare:workers";
import { z } from "zod";

/**
 * Where the notes live: Workers KV, bound as NOTES in wrangler.jsonc.
 *
 * Every copy of the Worker reads the same KV namespace, so a note saved by one copy can be read by
 * the next request, whichever copy answers it. A module-level Map would live in one copy's memory
 * only, and would be gone when Cloudflare starts a new copy or evicts this one.
 *
 * `env` from "cloudflare:workers" holds the bindings (it is configuration, not request data),
 * so it is safe to read from module code. Nothing here keeps notes between requests.
 */

// The kinds of note a sales rep writes. An enum lets the model pick from a fixed list.
export const NOTE_KINDS = ["call", "meeting", "email", "follow_up", "other"] as const;

// Shared field rules, reused by the tool input schemas so the limits are stated once.
export const NoteId = z.uuid().describe("The note's ID, as returned by create_note or list_notes.");
export const NoteAccount = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe('The customer account the note is about, for example "Karachi Foods".');
export const NoteKind = z
  .enum(NOTE_KINDS)
  .describe('What happened: "call", "meeting", "email", "follow_up" (something to do later) or "other".');
export const NoteText = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .describe("The note itself, in plain words. At most 2,000 characters.");

// One stored note. Values read back from KV are checked against this, not trusted blindly.
export const Note = z.object({
  id: NoteId,
  account: NoteAccount,
  kind: NoteKind,
  text: NoteText,
  createdAt: z.iso.datetime().describe("When the note was created, in ISO 8601 (UTC)."),
});
export type Note = z.infer<typeof Note>;

// A short summary kept in each key's KV metadata, so list_notes can show a page of notes
// with one list() call instead of one get() per note. KV allows up to 1,024 bytes of metadata.
const PREVIEW_LENGTH = 80;
const NoteMetadata = z.object({
  account: z.string(),
  kind: z.enum(NOTE_KINDS),
  preview: z.string(),
  createdAt: z.string(),
});
type NoteMetadata = z.infer<typeof NoteMetadata>;

export type NoteSummary = NoteMetadata & { id: string };

const KEY_PREFIX = "note:";
const keyFor = (id: string): string => `${KEY_PREFIX}${id}`;

function previewOf(text: string): string {
  return text.length <= PREVIEW_LENGTH ? text : `${text.slice(0, PREVIEW_LENGTH - 1)}…`;
}

export async function createNote(input: Pick<Note, "account" | "kind" | "text">): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    account: input.account,
    kind: input.kind,
    text: input.text,
    createdAt: new Date().toISOString(),
  };
  const metadata: NoteMetadata = {
    account: note.account,
    kind: note.kind,
    preview: previewOf(note.text),
    createdAt: note.createdAt,
  };
  await env.NOTES.put(keyFor(note.id), JSON.stringify(note), { metadata });
  return note;
}

/** Returns the note, or null when no note has this ID. */
export async function getNote(id: string): Promise<Note | null> {
  const stored = await env.NOTES.get(keyFor(id), "json");
  return stored === null ? null : Note.parse(stored);
}

/** Lists one page of note summaries. nextCursor is set when there are more pages. */
export async function listNotes(
  limit: number,
  cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  const page = await env.NOTES.list<NoteMetadata>({ prefix: KEY_PREFIX, limit, cursor });

  const notes: NoteSummary[] = page.keys.map((key) => ({
    id: key.name.slice(KEY_PREFIX.length),
    ...NoteMetadata.parse(key.metadata),
  }));
  // KV lists keys in name order, and the names are random IDs, so sort each page by date.
  notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return page.list_complete ? { notes } : { notes, nextCursor: page.cursor };
}

/** Deletes a note. Returns the deleted note, or null when no note had this ID. */
export async function deleteNote(id: string): Promise<Note | null> {
  const note = await getNote(id);
  if (note === null) return null;
  await env.NOTES.delete(keyFor(id));
  return note;
}
