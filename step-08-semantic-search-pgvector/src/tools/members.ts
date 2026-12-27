import type { McpServer } from "@modelcontextprotocol/server";
import type { AuthContext } from "better-auth";
import { getOrgAdapter } from "better-auth/plugins";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { auth } from "../auth/auth";
import { ORGANIZATION_OPTIONS } from "../auth/create-auth";
import type { TenantContext } from "../tenant/context";
import { forbidden, toolError } from "./errors";

/**
 * invite_member and remove_member: an admin manages who is in THEIR company (lesson 18.14).
 *
 * WHY NOT BETTER AUTH'S HTTP ENDPOINTS: /api/auth/organization/invite-member and remove-member expect a
 * signed-in BROWSER session (a cookie), and an MCP call carries an OAuth access token instead. So these
 * tools write through the organization plugin's own database adapter (getOrgAdapter), with the same
 * options as the plugin, and do the checks the endpoints would have done themselves:
 * - the caller is an admin of the company, by the role read from the database for THIS request;
 * - the company is tenant.orgId, from the verified token, never from the arguments;
 * - nobody removes themselves (and so the company always keeps at least one admin).
 *
 * WHAT A REMOVAL DOES: deletes the membership row. The removed person's token is still valid for a few
 * minutes, but src/tenant/context.ts re-reads the membership on every request, so their NEXT call is
 * refused with 403. Nothing waits for the token to expire.
 *
 * HOW AN INVITATION IS ACCEPTED: the server sends no email. The admin tells the person, who signs in
 * at /invitations with the invited email, which must be VERIFIED (requireEmailVerificationOnInvitation),
 * and accepts there. See step 7's TENANCY.md, "Invitations without email".
 */

// Emails are compared in lower case (as Better Auth stores them); the handlers lower-case the argument.
const Email = z.email("Give a full email address, such as sara@example.com.").max(254);

const InviteMemberInput = z.object({
  email: Email.describe("The email address of the person to invite, e.g. \"sara@example.com\"."),
  role: z
    .enum(["member", "admin"])
    .default("member")
    .describe("Their role once they accept: \"member\" (the default) or \"admin\". Only invite an admin if the user asked for one."),
});

const InviteMemberOutput = z.object({
  email: z.string().describe("Who was invited."),
  role: z.enum(["member", "admin"]).describe("The role they will get when they accept."),
  status: z.enum(["invited", "already_invited"]).describe("invited: a new invitation; already_invited: one was already waiting."),
  expires_at: z.string().describe("When the invitation expires, in ISO 8601 (UTC)."),
  accept_url: z.string().describe("The page where the invited person signs in, with that email, to accept."),
});

const RemoveMemberInput = z.object({
  email: Email.describe("The email address of the member to remove from the company, e.g. \"sara@example.com\"."),
});

const RemoveMemberOutput = z.object({
  email: z.string().describe("Who was removed."),
  removed_role: z.enum(["member", "admin"]).describe("The role they had."),
});

async function orgAdapter() {
  // Our auth's context is typed with our exact options, which is narrower than the general AuthContext the
  // adapter is declared with (for example baseURL: string, not string | undefined). It is the same object
  // at run time, so widening the type is safe.
  const context = (await auth.$context) as unknown as AuthContext;
  return getOrgAdapter(context, ORGANIZATION_OPTIONS);
}

export function registerMemberTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "invite_member",
    {
      title: "Invite a member (admins only)",
      description:
        "Invites a person, by email, to join the signed-in user's company as a member or an admin. No email is " +
        "sent: tell the user to share accept_url with the person, who signs in there with that same, verified email " +
        "to accept. Only company admins may use it; for anyone else it returns a 403 error. Use it when an admin " +
        "asks to add someone to their company.",
      inputSchema: InviteMemberInput,
      outputSchema: InviteMemberOutput,
      // Creates an invitation; asking again for the same person returns the waiting one rather than a second.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      if (tenant.role !== "admin") return forbidden("invite_member", "admin");
      const email = args.email.toLowerCase();
      const role = args.role;
      const acceptUrl = `${env.BETTER_AUTH_URL}/invitations`;
      try {
        const adapter = await orgAdapter();
        if (await adapter.findMemberByEmail({ email, organizationId: tenant.orgId })) {
          return toolError(`${email} is already a member of this company. Nothing to do.`);
        }

        const waiting = (await adapter.findPendingInvitation({ email, organizationId: tenant.orgId })).find(
          (invitation) => new Date(invitation.expiresAt) > new Date(),
        );
        if (waiting) {
          const result = {
            email,
            role: waiting.role === "admin" ? ("admin" as const) : ("member" as const),
            status: "already_invited" as const,
            expires_at: new Date(waiting.expiresAt).toISOString(),
            accept_url: acceptUrl,
          };
          return {
            content: [{ type: "text", text: `${email} already has an invitation waiting (as ${result.role}), until ${result.expires_at}. They accept it at ${acceptUrl}.` }],
            structuredContent: result,
          };
        }

        const context = await auth.$context;
        const inviter = await context.internalAdapter.findUserById(tenant.userId);
        if (!inviter) return toolError("Your account could not be found. Reconnect and try again.");
        const invitation = await adapter.createInvitation({
          invitation: { email, role, organizationId: tenant.orgId, teamIds: [] },
          user: inviter,
        });
        const result = {
          email,
          role,
          status: "invited" as const,
          expires_at: new Date(invitation.expiresAt).toISOString(),
          accept_url: acceptUrl,
        };
        return {
          content: [
            {
              type: "text",
              text:
                `Invited ${email} as ${role}. No email was sent: ask them to sign in (or sign up) at ${acceptUrl} with ` +
                `${email}, verified, and accept. The invitation expires ${result.expires_at}.`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        console.error("[invite_member] failed", error instanceof Error ? error.name : "unknown");
        return toolError("The invitation could not be created because of a server problem. Nothing was changed. Try again in a moment.");
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member (admins only)",
      description:
        "Removes a person, by email, from the signed-in user's company. They lose access to the company's data on " +
        "their very next request. It can't remove the signed-in user themselves. Only company admins may use it; for " +
        "anyone else it returns a 403 error. Confirm the email with the user before calling it.",
      inputSchema: RemoveMemberInput,
      outputSchema: RemoveMemberOutput,
      // It takes away someone's access: a client should ask the user before running it.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      if (tenant.role !== "admin") return forbidden("remove_member", "admin");
      const email = args.email.toLowerCase();
      try {
        const adapter = await orgAdapter();
        // Looked up only inside the caller's company: the same answer whether the person doesn't exist at all
        // or belongs to some other company, so this tool can't be used to find out who uses Stockroom.
        const member = await adapter.findMemberByEmail({ email, organizationId: tenant.orgId });
        if (!member) return toolError(`${email} is not a member of this company. Check the address with list_company_members.`);
        if (member.userId === tenant.userId) {
          return toolError("You can't remove yourself. Ask another admin of your company to do it.");
        }
        if (member.role === "admin") {
          // Never leave a company without an admin. The caller is an admin, so this only matters if the
          // caller's own membership changed mid-request; it is cheap to make sure.
          const admins = await env.AUTH_DB.prepare(`SELECT count(*) AS n FROM "member" WHERE "organizationId" = ?1 AND "role" = 'admin'`)
            .bind(tenant.orgId)
            .first<{ n: number }>();
          if ((admins?.n ?? 0) <= 1) return toolError("That is the company's last admin. Make someone else an admin first.");
        }
        await adapter.deleteMember({ memberId: member.id, organizationId: tenant.orgId, userId: member.userId });
        const removedRole = member.role === "admin" ? ("admin" as const) : ("member" as const);
        return {
          content: [{ type: "text", text: `Removed ${email} (${removedRole}) from the company. Their next request will be refused.` }],
          structuredContent: { email, removed_role: removedRole },
        };
      } catch (error) {
        console.error("[remove_member] failed", error instanceof Error ? error.name : "unknown");
        return toolError("The member could not be removed because of a server problem. Nothing was changed. Try again in a moment.");
      }
    },
  );
}
