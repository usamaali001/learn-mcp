import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { forbidden, toolError } from "./errors";

const ListCompanyMembersInput = z.object({});

const CompanyMember = z.object({
  name: z.string().describe("The member's display name."),
  email: z.string().describe("The member's sign-in email."),
  role: z.enum(["admin", "member"]).describe("Their role in the company: admin or member."),
  joinedAt: z.string().describe("When they joined the company, in ISO 8601 (UTC)."),
});

const ListCompanyMembersOutput = z.object({
  members: z.array(CompanyMember).describe("Everyone in the signed-in user's company, admins first."),
});

// A company with more people than this is a step 6 problem (paging over a real database).
const MEMBER_LIMIT = 200;

/**
 * Admin-only: who is in my company? It shows the role check at work.
 *
 * The role is checked HERE, in the handler, on every call, using the role resolved from the database
 * for this request. Hiding the tool from members' tool lists would not be enough on its own: anyone
 * who knows the name can still call it.
 */
export function registerListCompanyMembers(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admins only)",
      description:
        "Lists the people in the signed-in user's company, with each person's name, email and role. " +
        "Only company admins may use it; for anyone else it returns a 403 error. " +
        "Use it when an admin asks who is in their company or what role someone has.",
      inputSchema: ListCompanyMembersInput,
      outputSchema: ListCompanyMembersOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (tenant.role !== "admin") return forbidden("list_company_members", "admin");

      let rows: { name: string; email: string; role: string; createdAt: string }[];
      try {
        // The company comes from the verified token (tenant.orgId), never from the model.
        const result = await env.AUTH_DB.prepare(
          `SELECT u."name", u."email", m."role", m."createdAt"
             FROM "member" m JOIN "user" u ON u."id" = m."userId"
            WHERE m."organizationId" = ?1
            ORDER BY m."role" = 'admin' DESC, u."name"
            LIMIT ?2`,
        )
          .bind(tenant.orgId, MEMBER_LIMIT)
          .all<{ name: string; email: string; role: string; createdAt: string }>();
        rows = result.results;
      } catch (error) {
        console.error("[list_company_members] member lookup failed", error);
        return toolError("The company directory had a problem. Try again in a moment.");
      }

      const members = rows.map((row) => ({
        name: row.name,
        email: row.email,
        role: row.role === "admin" ? ("admin" as const) : ("member" as const),
        joinedAt: new Date(row.createdAt).toISOString(),
      }));
      const lines = members.map((m) => `- ${m.name} <${m.email}>: ${m.role}`);
      return {
        content: [{ type: "text", text: `${members.length} member(s):\n${lines.join("\n")}` }],
        structuredContent: { members },
      };
    },
  );
}
