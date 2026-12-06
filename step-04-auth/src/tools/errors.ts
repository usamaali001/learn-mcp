/**
 * Tool errors the model can act on.
 *
 * A tool never throws for an expected problem. It returns a normal result with isError: true and a
 * message that says what went wrong and what to do next, because the model reads that message and
 * decides its next call from it (book lesson 17.3). A thrown error reaches the model, if at all, as
 * an opaque failure, and the model may tell the user the whole server is down.
 *
 * Bad arguments (an empty text, an unknown kind, a malformed ID) never reach these helpers: the SDK
 * checks every call against the tool's Zod input schema first, and returns the rule's own message
 * (see src/notes/store.ts) as an isError result.
 */

export interface ToolErrorResult {
  [key: string]: unknown;
  isError: true;
  content: { type: "text"; text: string }[];
}

export function toolError(message: string): ToolErrorResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

/** For get_note and delete_note when no note has the ID. */
export function noteNotFound(id: string): ToolErrorResult {
  return toolError(
    `No note has the ID ${id}. It may have been deleted, or the ID may be wrong. ` +
      "Call list_notes to see the current notes and their IDs. If the note was saved less than a minute ago, " +
      "it may not have reached every location yet: try again shortly.",
  );
}

/**
 * The 403-style answer for a signed-in user whose role doesn't allow the tool. It isn't a fault, and
 * retrying won't help, so it says that plainly and names the role that would.
 */
export function forbidden(tool: string, requiredRole: string): ToolErrorResult {
  return toolError(
    `Forbidden (403): ${tool} is only for company ${requiredRole}s, and the signed-in user's role doesn't allow it. ` +
      `Don't retry. Tell the user to ask an ${requiredRole} of their company if they need this.`,
  );
}

/** For list_notes when KV rejects the cursor it was given. */
export function invalidCursor(): ToolErrorResult {
  return toolError(
    "That cursor is not valid, or it has expired. Call list_notes again without a cursor to start from the " +
      "first page, then use the nextCursor from that result.",
  );
}

/**
 * For anything unexpected inside the notes store (KV unreachable, a stored value in the wrong shape).
 * The details go to the Worker's log for us, not to the model: they would not help it, and internal
 * details do not belong in a tool result. `nextStep` tells the model what is safe to do next.
 */
export function storeFailure(tool: string, error: unknown, nextStep: string): ToolErrorResult {
  console.error(`[${tool}] notes store failure`, error);
  return toolError(
    `The notes store had a problem handling this request. It is a fault on the server, not a mistake in ` +
      `your request. ${nextStep} If it keeps failing, tell the user the notes service is having a problem.`,
  );
}
