/**
 * Tool errors the model can act on.
 *
 * A tool never throws for an expected problem. It returns a normal result with isError: true and a
 * message that says what went wrong and what to do next, because the model reads that message and
 * decides its next call from it (book lesson 17.3). A thrown error reaches the model, if at all, as
 * an opaque failure, and the model may tell the user the whole server is down.
 *
 * Bad arguments (an unknown question, a date in the wrong format) never reach these helpers: the SDK
 * checks every call against the tool's Zod input schema first, and returns the rule's own message as
 * an isError result.
 */

import { safeErrorFields } from "../db/client";

export interface ToolErrorResult {
  [key: string]: unknown;
  isError: true;
  content: { type: "text"; text: string }[];
}

export function toolError(message: string): ToolErrorResult {
  return { isError: true, content: [{ type: "text", text: message }] };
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

/**
 * For anything unexpected while reading the sales database (Neon unreachable, a query that failed).
 * The details go to the Worker's log for us, not to the model: they would not help it, and internal
 * details (table names, connection errors) do not belong in a tool result. `nextStep` tells the model
 * what is safe to do next.
 */
export function databaseFailure(tool: string, error: unknown, nextStep: string): ToolErrorResult {
  // Only the kind of error, never its detail: a Postgres error can quote a company's row (lesson 19.10).
  console.error(`[${tool}] database failure`, safeErrorFields(error));
  return toolError(
    `The sales database had a problem handling this request. It is a fault on the server, not a mistake in ` +
      `your request. ${nextStep} If it keeps failing, tell the user the sales data service is having a problem.`,
  );
}

/**
 * For when the embedding model fails: unreachable, over the daily free allowance, or a wrong-sized answer. Only
 * the message's kind is logged: the text we sent is the user's question or a company's document.
 */
export function embeddingFailure(tool: string, error: unknown): ToolErrorResult {
  console.error(`[${tool}] embedding failed`, error instanceof Error ? error.name : "unknown");
  return toolError(
    "Search by meaning isn't available right now, because the service that reads the text's meaning had a problem. It is a fault " +
      "on the server, not a mistake in your request, and nothing was saved or changed. Try again in a moment. If it keeps " +
      "failing, tell the user that policy and product search is having a problem, and don't answer from general knowledge.",
  );
}
