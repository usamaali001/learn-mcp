import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { type Db, forTenant } from "../db/client";
import { QUESTIONS, QUESTION_NAMES } from "./business-questions";
import { databaseFailure, toolError } from "./errors";
import { Cell, markdownTable, type Row } from "./format";

const questionList = QUESTION_NAMES.map((name) => `${name}: ${QUESTIONS[name].description}`).join(" ");

const AnswerBusinessQuestionInput = z.object({
  question: z.enum(QUESTION_NAMES).describe(`Which question to answer. ${questionList}`),
  from: z.iso
    .date()
    .optional()
    .describe("Optional. The first order date to include, as YYYY-MM-DD. Leave it out to start from the first order."),
  to: z.iso
    .date()
    .optional()
    .describe("Optional. The last order date to include, as YYYY-MM-DD. Leave it out to go up to the latest order."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe("How many rows to return for the ranked questions (top_*, recent_orders, largest_orders). 1 to 50, default 10."),
});

const AnswerBusinessQuestionOutput = z.object({
  question: z.enum(QUESTION_NAMES).describe("The question that was answered."),
  description: z.string().describe("What the question answers."),
  period: z
    .object({ from: z.string().nullable(), to: z.string().nullable() })
    .describe("The order dates included; null means no bound."),
  columns: z.array(z.string()).describe("The column names, in order."),
  rows: z.array(z.record(z.string(), Cell)).describe("The answer. Money is text with two decimals, such as \"1950.00\"."),
  rowCount: z.number().int().describe("How many rows were returned."),
  note: z.string().optional().describe("Something the user should know about this answer, such as no data yet."),
});

export type AnswerArgs = { question: (typeof QUESTION_NAMES)[number]; from?: string | undefined; to?: string | undefined; limit: number };

/**
 * The queries behind answer_business_question, for one company. Kept apart from the registration so the
 * query check (test/query-check.test.ts) can run them as a role that skips row-level security.
 */
export async function answerQuestion(db: Db, orgId: string, args: AnswerArgs): Promise<{ rows: Row[]; hasData: boolean }> {
  const definition = QUESTIONS[args.question];
  const values: unknown[] = [orgId, args.from ?? null, args.to ?? null];
  if (definition.usesLimit) values.push(args.limit);
  const rows = await db.query<Row>(definition.sql, values);
  const [check] = await db.query<{ has_data: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM public.orders WHERE org_id = $1) AS has_data",
    [orgId],
  );
  return { rows, hasData: check?.has_data === true };
}

/**
 * answer_business_question: the model picks one of ten named questions; we run the fixed query for it.
 * The company is tenant.orgId, from the verified token. There is no input for it, so the model
 * can't ask about another company even if a user (or a prompt injection) tells it to.
 */
export function registerAnswerBusinessQuestion(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed questions about the signed-in user's company's sales, from its orders, " +
        "customers and products: revenue by month, category or city, top products and customers, recent " +
        "and largest orders, unsold products, price history, or a one-row summary. Use it whenever the user " +
        "asks about their sales numbers. Narrow it to a period with from and to. If no question fits, say so " +
        "rather than guessing; it can't run custom queries. For the table layout use describe_schema instead.",
      inputSchema: AnswerBusinessQuestionInput,
      outputSchema: AnswerBusinessQuestionOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, from, to, limit }) => {
      if (from !== undefined && to !== undefined && from > to) {
        return toolError(`The period is empty: from (${from}) is after to (${to}). Swap them or widen the period, then try again.`);
      }

      const definition = QUESTIONS[question];
      let rows: Row[];
      let hasData: boolean;
      try {
        ({ rows, hasData } = await forTenant(tenant, (db) => answerQuestion(db, tenant.orgId, { question, from, to, limit })));
      } catch (error) {
        return databaseFailure("answer_business_question", error, "Try the same question once more in a moment.");
      }

      let note: string | undefined;
      if (!hasData) {
        note =
          "The signed-in user's company has no sales data yet, so every answer is empty. Tell the user their " +
          "company's data hasn't been loaded; an admin of the server can copy in the demo data.";
      } else if (rows.length === 0) {
        note = "No sales match this period. Try a wider period, or leave out from and to.";
      }

      const period = { from: from ?? null, to: to ?? null };
      const heading =
        `${question}: ${definition.description}` +
        (from || to ? ` Period: ${from ?? "start"} to ${to ?? "latest"}.` : "");
      return {
        content: [
          { type: "text", text: [heading, markdownTable(definition.columns, rows), note].filter(Boolean).join("\n\n") },
        ],
        structuredContent: {
          question,
          description: definition.description,
          period,
          columns: [...definition.columns],
          rows,
          rowCount: rows.length,
          ...(note ? { note } : {}),
        },
      };
    },
  );
}
