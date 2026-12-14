import { z } from "zod";

/** A value in a result row. Postgres numeric (money) arrives as text, so "1950.00" stays exact. */
export const Cell = z.union([z.string(), z.number(), z.null()]);
export type Cell = z.infer<typeof Cell>;
export type Row = Record<string, Cell>;

/**
 * The text that goes beside the structured result: a Markdown table of EVERY row.
 *
 * Some clients give the model only this text, not structuredContent (Claude did, in our first test:
 * it said three price rows were "cut off"). So the text must hold the whole answer. Each query caps
 * its own rows (a limit, or a fixed LIMIT), which is what keeps the answer small enough for a context.
 */
export function markdownTable(columns: readonly string[], rows: readonly Row[]): string {
  if (rows.length === 0) return "(no rows)";
  return [
    `| ${columns.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${columns.map((column) => String(row[column] ?? "")).join(" | ")} |`),
  ].join("\n");
}
