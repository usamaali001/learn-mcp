import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import { DocumentRejected, MAX_DOCUMENT_CHARS, MAX_RULES, type PreparedDocument, prepareDocument, saveDocument } from "../search/store";
import { embedder } from "../search/worker-embedder";
import type { TenantContext } from "../tenant/context";
import { databaseFailure, embeddingFailure, forbidden, toolError } from "./errors";

/**
 * add_policy_document: an admin adds a policy document to THEIR company, or replaces one.
 *
 * The order matters:
 * 1. The role, read from the database for this request, is checked first. A member's document is never
 *    embedded, so a member can't spend the company's Workers AI allowance either.
 * 2. The document is split into one passage per rule and embedded, with no database connection open.
 * 3. The old version's passages are deleted and the new ones written in ONE transaction. A search running at
 *    the same moment sees the whole old document or the whole new one. If anything fails, the old one stays.
 *
 * Lines that belong to no numbered rule (a heading, an introduction) are not searchable, so the result says which
 * lines were skipped. A rule that was silently left out would look like "the policies don't cover it".
 */

const AddPolicyDocumentInput = z.object({
  document: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lower-case letters, digits and dashes, such as credit-terms.")
    .describe("A short name for the document, e.g. \"returns\" or \"credit-terms\". Using an existing name REPLACES that document."),
  title: z.string().trim().min(1).max(120).describe("The title people will see in citations, e.g. \"Returns policy\"."),
  content: z
    .string()
    .min(1)
    .describe(
      `The whole document, word for word as the user gave it, with each rule on its own numbered line ("1. ..."). At most ` +
        `${MAX_DOCUMENT_CHARS} characters and ${MAX_RULES} rules. Keep the user's line breaks, because citations use line numbers.`,
    ),
});

const AddPolicyDocumentOutput = z.object({
  document: z.string(),
  title: z.string(),
  status: z.enum(["added", "replaced"]).describe("replaced: an earlier version with the same name is gone."),
  rules: z.array(z.object({ line: z.number().int(), text: z.string() })).describe("Each rule that is now searchable, with its line."),
  skipped_lines: z.array(z.number().int()).describe("Lines with text that belong to no numbered rule. They are not searchable."),
});

export function registerAddPolicyDocument(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document (admins only)",
      description:
        "Saves a policy document for the signed-in user's company and makes each numbered rule searchable with " +
        "search_sales_policy. If the company already has a document with the same short name, it REPLACES the whole " +
        "document, so confirm with the user before replacing one. Only company admins may use it; for anyone else it " +
        "returns a 403 error. Save only text the user gave you: never write or change a rule yourself. Tell the user " +
        "about any skipped_lines, because those lines can't be found by a search.",
      inputSchema: AddPolicyDocumentInput,
      outputSchema: AddPolicyDocumentOutput,
      // Replacing deletes the earlier version, so a client should ask first. Saving the same document twice
      // leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ document, title, content }) => {
      if (tenant.role !== "admin") return forbidden("add_policy_document", "admin");
      let prepared: PreparedDocument;
      try {
        prepared = await prepareDocument({ documentId: document, title, content }, embedder());
      } catch (error) {
        if (error instanceof DocumentRejected) return toolError(`${error.message} Nothing was saved.`);
        return embeddingFailure("add_policy_document", error);
      }
      let replaced: boolean;
      try {
        ({ replaced } = await forTenant(tenant, (db) => saveDocument(db, tenant.orgId, prepared, tenant.userId), { write: true }));
      } catch (error) {
        return databaseFailure("add_policy_document", error, "Nothing was saved, and any earlier version is unchanged. Try again in a moment.");
      }
      const status = replaced ? ("replaced" as const) : ("added" as const);
      const rules = prepared.passages.map(({ line, content: text }) => ({ line, text }));
      const skipped = prepared.skippedLines;
      return {
        content: [
          {
            type: "text",
            text:
              `${replaced ? "Replaced" : "Added"} "${title}" (${document}) with ${rules.length} searchable rule(s):\n` +
              rules.map((rule) => `- line ${rule.line}: ${rule.text}`).join("\n") +
              (skipped.length > 0 ? `\nNot searchable, because they are not numbered rules: line(s) ${skipped.join(", ")}.` : ""),
          },
        ],
        structuredContent: { document, title, status, rules, skipped_lines: skipped },
      };
    },
  );
}
