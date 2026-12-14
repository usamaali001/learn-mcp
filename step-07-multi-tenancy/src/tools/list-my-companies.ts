import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { toolError } from "./errors";

/**
 * list_my_companies: which companies the signed-in person belongs to, and which one this connection is for.
 *
 * There is deliberately NO switch_company tool. A token speaks for ONE company for its whole life: the
 * person picked it on /select-company when they connected, and it is the org_id claim. If a tool could
 * change the company, a prompt injection in one company's data could make the model switch and read
 * another's. So to work in another company the person reconnects the app and picks it.
 *
 * It lists only the caller's OWN memberships (by tenant.userId from the token), and shows names, not IDs:
 * no tool takes a company ID, so the model has no use for one.
 */

const ListMyCompaniesInput = z.object({});

const Company = z.object({
  name: z.string().describe("The company's name."),
  role: z.enum(["admin", "member"]).describe("The signed-in user's role in that company."),
  current: z.boolean().describe("true for the company this connection works in."),
});

const ListMyCompaniesOutput = z.object({
  companies: z.array(Company).describe("Every company the signed-in user belongs to, the current one first."),
  how_to_switch: z.string().describe("What the user must do to work in another company."),
});

const HOW_TO_SWITCH =
  "This connection works in one company only. To work in another, disconnect and reconnect this app " +
  "(in Claude or ChatGPT's connector settings) and pick that company when asked.";

export function registerListMyCompanies(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists the companies the signed-in user belongs to, their role in each, and which one this connection is " +
        "working in. It can't switch companies: to work in another company the user must reconnect the app and " +
        "pick it. Use it when the user asks which company they are in, or wants to work in a different one.",
      inputSchema: ListMyCompaniesInput,
      outputSchema: ListMyCompaniesOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      let rows: { id: string; name: string; role: string }[];
      try {
        const result = await env.AUTH_DB.prepare(
          `SELECT o."id", o."name", m."role"
             FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
            WHERE m."userId" = ?1
            ORDER BY m."createdAt"
            LIMIT 100`,
        )
          .bind(tenant.userId)
          .all<{ id: string; name: string; role: string }>();
        rows = result.results;
      } catch (error) {
        console.error("[list_my_companies] lookup failed", error instanceof Error ? error.name : "unknown");
        return toolError("The company directory had a problem. Try again in a moment.");
      }

      const companies = rows
        .map((row) => ({
          name: row.name,
          role: row.role === "admin" ? ("admin" as const) : ("member" as const),
          current: row.id === tenant.orgId,
        }))
        .sort((a, b) => Number(b.current) - Number(a.current));
      const lines = companies.map((c) => `- ${c.name}: ${c.role}${c.current ? " (this connection)" : ""}`);
      return {
        content: [{ type: "text", text: `You belong to ${companies.length} company(ies):\n${lines.join("\n")}\n\n${HOW_TO_SWITCH}` }],
        structuredContent: { companies, how_to_switch: HOW_TO_SWITCH },
      };
    },
  );
}
