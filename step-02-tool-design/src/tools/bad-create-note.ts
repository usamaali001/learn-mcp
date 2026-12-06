import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createNote } from "../notes/store";

/**
 * ⚠️ A DELIBERATELY BAD version of create_note, kept only for comparison (see TOOL-DESIGN.md).
 *
 * It is never registered in src/server.ts, so the deployed server does not offer it. Every mistake
 * below is on purpose; the good version is src/tools/create-note.ts.
 */
export function registerBadCreateNote(server: McpServer): void {
  server.registerTool(
    // Mistake 1: a vague name. "save" what? It shares no words with how users talk ("note", "account").
    "save",
    {
      // Mistake 2: no title and no description, so the model sees only the name and the schema.

      // Mistake 3: a loose schema. One free-form string, no limits, no enum, no descriptions.
      // The model has to guess the format, and anything (an empty string, 50,000 characters) gets in,
      // which later breaks get_note, because the stored note no longer matches the Note schema.
      inputSchema: z.object({
        data: z.string(),
        type: z.string().optional(),
      }),
      // Mistake 4: no outputSchema and no annotations, so hosts must assume the worst about side effects.
    },
    async ({ data, type }) => {
      // Mistake 5: the server guesses the structure from the free text ("account: text").
      const [account = "unknown", ...rest] = data.split(":");
      await createNote({
        account: account.trim().slice(0, 100) || "unknown",
        // An unknown type silently becomes "other" instead of being reported.
        kind: type === "call" || type === "meeting" || type === "email" || type === "follow_up" ? type : "other",
        text: rest.join(":").trim() || data,
      });
      // Mistake 6: a bare "ok". No ID, so the model cannot read, show or delete what it just saved.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
