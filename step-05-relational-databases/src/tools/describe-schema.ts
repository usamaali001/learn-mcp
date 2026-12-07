import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "../auth/identity";
import { readOnly } from "../db/client";
import { databaseFailure } from "./errors";

/**
 * The tables describe_schema may show: the five normalized sales tables, in the order they're best read.
 * A fixed list, not "everything in the database": the migration log and the staging tables are not
 * part of the design the tools use, and a new table only appears here once we add it on purpose.
 */
const TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

const DescribeSchemaInput = z.object({
  table: z
    .enum(TABLES)
    .optional()
    .describe("Optional. One table to describe. Leave it out to describe all five sales tables."),
});

const Column = z.object({
  name: z.string(),
  type: z.string().describe("The Postgres type, such as integer, text, date or numeric(10,2)."),
  nullable: z.boolean().describe("Whether the column may be empty (NULL)."),
  generated: z.boolean().describe("Whether the database fills it in itself (an identity column)."),
  description: z.string().nullable().describe("What the column means, from the schema's comments."),
});

const Constraint = z.object({
  kind: z.enum(["primary key", "foreign key", "unique", "check"]),
  name: z.string(),
  definition: z.string().describe("The rule as Postgres states it, such as PRIMARY KEY (org_id, order_id)."),
});

const Table = z.object({
  name: z.string(),
  description: z.string().nullable().describe("What one row of the table is, from the schema's comments."),
  rowsInYourCompany: z.number().int().describe("How many rows the signed-in user's company has in this table."),
  columns: z.array(Column),
  constraints: z.array(Constraint).describe("Primary key, foreign keys, unique and check rules."),
});

const DescribeSchemaOutput = z.object({
  tables: z.array(Table),
  notes: z.array(z.string()).describe("Rules that hold across all the tables."),
});

const KIND = { p: "primary key", f: "foreign key", u: "unique", c: "check" } as const;

// Facts about the design that no single column says on its own.
const NOTES = [
  "Every table has org_id, the company the row belongs to. It starts every primary key and is part of every foreign key, so a row can only point at a row of the same company.",
  "order_items.unit_price is the price a line was sold at, a copy of products.list_price at the time of sale on purpose, so old orders keep their price when the catalog changes.",
  "The design is in third normal form: each fact (a customer's city, a product's category) is stored once, in the table it describes.",
];

/**
 * describe_schema: tables, columns, keys and constraints, read from Postgres's own catalog, so the
 * answer always matches the real database. The descriptions are the COMMENT ON texts from migration 0004.
 *
 * The layout is the same for every company. The only company-specific part is the row counts, and
 * those are counted for identity.orgId only.
 */
export function registerDescribeSchema(server: McpServer, identity: Identity): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describes the sales database's tables (customers, categories, products, orders, order_items): what " +
        "each one holds, its columns and types, its primary and foreign keys, its rules, and how many rows the " +
        "signed-in user's company has. Use it when the user asks how the data is organized, what a column " +
        "means or how the tables relate. For actual sales figures use answer_business_question instead.",
      inputSchema: DescribeSchemaInput,
      outputSchema: DescribeSchemaOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ table }) => {
      const wanted: string[] = table ? [table] : [...TABLES];

      let tables: z.infer<typeof Table>[];
      try {
        tables = await readOnly(async (db) => {
          const tableRows = await db.query<{ name: string; description: string | null }>(
            `SELECT c.relname AS name, obj_description(c.oid, 'pg_class') AS description
               FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = ANY($1::text[])
              ORDER BY array_position($1::text[], c.relname::text)`,
            [wanted],
          );
          const columnRows = await db.query<{
            table_name: string;
            name: string;
            type: string;
            nullable: boolean;
            generated: boolean;
            description: string | null;
          }>(
            `SELECT c.relname AS table_name, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
                    NOT a.attnotnull AS nullable, a.attidentity <> '' AS generated,
                    col_description(c.oid, a.attnum) AS description
               FROM pg_attribute a
               JOIN pg_class c ON c.oid = a.attrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relname = ANY($1::text[]) AND a.attnum > 0 AND NOT a.attisdropped
              ORDER BY c.relname, a.attnum`,
            [wanted],
          );
          const constraintRows = await db.query<{ table_name: string; name: string; kind: keyof typeof KIND; definition: string }>(
            `SELECT c.relname AS table_name, k.conname AS name, k.contype AS kind, pg_get_constraintdef(k.oid) AS definition
               FROM pg_constraint k
               JOIN pg_class c ON c.oid = k.conrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relname = ANY($1::text[]) AND k.contype IN ('p', 'f', 'u', 'c')
              ORDER BY c.relname, array_position(ARRAY['p', 'f', 'u', 'c']::"char"[], k.contype), k.conname`,
            [wanted],
          );
          // The table names come from TABLES above, never from the model, so they can go into the SQL.
          // The company is a parameter.
          const [counts] = await db.query<Record<string, number>>(
            `SELECT ${wanted.map((name) => `(SELECT count(*)::int FROM public.${name} WHERE org_id = $1) AS ${name}`).join(", ")}`,
            [identity.orgId],
          );

          return tableRows.map((t) => ({
            name: t.name,
            description: t.description,
            rowsInYourCompany: counts?.[t.name] ?? 0,
            columns: columnRows
              .filter((c) => c.table_name === t.name)
              .map(({ name, type, nullable, generated, description }) => ({ name, type, nullable, generated, description })),
            constraints: constraintRows
              .filter((k) => k.table_name === t.name)
              .map((k) => ({ kind: KIND[k.kind], name: k.name, definition: k.definition })),
          }));
        });
      } catch (error) {
        return databaseFailure("describe_schema", error, "Try again in a moment.");
      }

      const text = tables
        .map((t) => {
          const keys = t.constraints
            .filter((k) => k.kind === "primary key" || k.kind === "foreign key")
            .map((k) => `  ${k.definition}`);
          const columns = t.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ");
          return [`${t.name} (${t.rowsInYourCompany} rows in your company): ${t.description ?? ""}`, `  columns: ${columns}`, ...keys].join("\n");
        })
        .join("\n\n");
      return {
        content: [{ type: "text", text: `${text}\n\n${NOTES.join("\n")}` }],
        structuredContent: { tables, notes: NOTES },
      };
    },
  );
}
