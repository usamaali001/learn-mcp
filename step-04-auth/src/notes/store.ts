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
// Each rule carries its own message: when a call breaks a rule, the SDK returns that message to the
// model as a tool error (isError: true), so the message should say how to fix the call.
export const NoteId = z
  .string()
  .regex(/^\d{13}-[0-9a-f]{8}$/, 'A note ID looks like "8233076421857-4f9c2a1b". Get it from list_notes.')
  .describe('The note\'s ID, as returned by create_note or list_notes, for example "8233076421857-4f9c2a1b".');

// KV lists keys in name order. Building the ID from a countdown of milliseconds makes newer notes
// sort first, so list_notes pages run newest to oldest across ALL pages, not just within one.
// The random part keeps two notes saved in the same millisecond apart.
const NEWEST_FIRST_BASE = 9_999_999_999_999; // the largest 13-digit number (year 2286 in ms)
function newNoteId(now: number): string {
  const countdown = String(NEWEST_FIRST_BASE - now).padStart(13, "0");
  return `${countdown}-${crypto.randomUUID().slice(0, 8)}`;
}

export const NoteAccount = z
  .string()
  .trim()
  .min(1, 'Give the customer account the note is about, for example "Karachi Foods".')
  .max(100, "The account name is limited to 100 characters. Use the company's usual short name.")
  .describe('The customer account the note is about, for example "Karachi Foods".');
export const NoteKind = z
  .enum(NOTE_KINDS, {
    error: 'The kind must be one of "call", "meeting", "email", "follow_up" or "other". Use "other" if none fits.',
  })
  .describe('What happened: "call", "meeting", "email", "follow_up" (something to do later) or "other".');
export const NoteText = z
  .string()
  .trim()
  .min(1, "The note text is empty. Give the note itself, in plain words.")
  .max(2000, "The note text is limited to 2,000 characters. Shorten it, or split it into two notes.")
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
  account: z.string().describe("The customer account the note is about."),
  kind: z.enum(NOTE_KINDS).describe("What happened: call, meeting, email, follow_up or other."),
  preview: z.string().describe("The first 80 characters of the note's text."),
  createdAt: z.string().describe("When the note was created, in ISO 8601 (UTC)."),
});
type NoteMetadata = z.infer<typeof NoteMetadata>;

// One line of list_notes: the metadata plus the note's ID. Also list_notes' output schema.
export const NoteSummary = NoteMetadata.extend({
  id: z.string().describe("The note's ID. Pass it to get_note or delete_note."),
});
export type NoteSummary = z.infer<typeof NoteSummary>;

/**
 * Whose notes these are. Always built from the verified Identity (src/auth/identity.ts), never from a
 * tool argument, so the model can't ask for someone else's notes.
 */
export interface NoteOwner {
  orgId: string;
  userId: string;
}

// Every key starts with the company and then the user: org:<orgId>:user:<userId>:note:<noteId>.
// A list only ever asks KV for one owner's prefix, and a get or delete only ever builds a key inside
// it, so another user's note is unreachable even if someone knows or guesses its ID.
const prefixFor = (owner: NoteOwner): string => `org:${owner.orgId}:user:${owner.userId}:note:`;
const keyFor = (owner: NoteOwner, id: string): string => `${prefixFor(owner)}${id}`;

function previewOf(text: string): string {
  return text.length <= PREVIEW_LENGTH ? text : `${text.slice(0, PREVIEW_LENGTH - 1)}…`;
}

export async function createNote(owner: NoteOwner, input: Pick<Note, "account" | "kind" | "text">): Promise<Note> {
  const now = Date.now();
  const note: Note = {
    id: newNoteId(now),
    account: input.account,
    kind: input.kind,
    text: input.text,
    createdAt: new Date(now).toISOString(),
  };
  const metadata: NoteMetadata = {
    account: note.account,
    kind: note.kind,
    preview: previewOf(note.text),
    createdAt: note.createdAt,
  };
  await env.NOTES.put(keyFor(owner, note.id), JSON.stringify(note), { metadata });
  return note;
}

/** Returns the owner's note, or null when THIS owner has no note with this ID. */
export async function getNote(owner: NoteOwner, id: string): Promise<Note | null> {
  const stored = await env.NOTES.get(keyFor(owner, id), "json");
  return stored === null ? null : Note.parse(stored);
}

/** Lists one page of the owner's note summaries. nextCursor is set when there are more pages. */
export async function listNotes(
  owner: NoteOwner,
  limit: number,
  cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  const prefix = prefixFor(owner);
  const page = await env.NOTES.list<NoteMetadata>({ prefix, limit, cursor });

  // Already newest first: the IDs are built to sort that way (see newNoteId).
  const notes: NoteSummary[] = page.keys.map((key) => ({
    id: key.name.slice(prefix.length),
    ...NoteMetadata.parse(key.metadata),
  }));

  return page.list_complete ? { notes } : { notes, nextCursor: page.cursor };
}

/** Deletes one of the owner's notes. Returns the deleted note, or null when the owner had none with this ID. */
export async function deleteNote(owner: NoteOwner, id: string): Promise<Note | null> {
  const note = await getNote(owner, id);
  if (note === null) return null;
  await env.NOTES.delete(keyFor(owner, id));
  return note;
}
