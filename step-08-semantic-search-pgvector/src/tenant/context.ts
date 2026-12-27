import type { JWTPayload } from "jose";

/** Which isolation model a company's data uses (see step 7's TENANCY.md). */
export type Tier = "shared" | "dedicated";

/**
 * The tenant context: WHO is calling and FOR WHICH COMPANY, resolved once per request and handed to
 * every tool, resource and prompt. Nothing the model sends can change it.
 */
export interface TenantContext {
  /** The company this connection is for: the token's `org_id` claim, chosen when the user connected. */
  orgId: string;
  /** The signed-in user: the token's `sub` claim. */
  userId: string;
  /** The user's CURRENT role in that company, read from the database on this request. */
  role: "admin" | "member";
  /** How the company's data is kept apart: shared tables with row-level security, or its own database. */
  tier: Tier;
  /**
   * Which Hyperdrive binding reaches the company's database: HYPERDRIVE for every shared-tier company,
   * HYPERDRIVE_<NAME> for a dedicated one. Only the tenant router (src/db/client.ts) reads it: a tool
   * never knows, or needs to know, which tier it is serving.
   */
  databaseBinding: string;
}

/**
 * Turns a VERIFIED access token into a tenant context, or null if the user is no longer a member of
 * the company the token was issued for.
 *
 * - The user and company come only from the token, which Better Auth signed and requireMcpAuth has
 *   already checked (signature, issuer, audience, expiry). A token speaks for one company for its
 *   whole life: there is no tool that switches it. To work in another company, the user reconnects.
 * - Membership and role are read from D1 on EVERY request, not trusted from the token. A token stays
 *   valid until it expires (book lesson 18.14), so without this check a removed member could keep
 *   working for up to an hour. With it, removal or demotion takes effect on the very next call.
 * - The tier and database come from the `tenant` table in the same query. A company with no row is a
 *   shared-tier company (the default for every new sign-up).
 */
export async function resolveTenantContext(db: D1Database, claims: JWTPayload): Promise<TenantContext | null> {
  const userId = claims.sub;
  const orgId = claims["org_id"];
  if (typeof userId !== "string" || typeof orgId !== "string" || !userId || !orgId) return null;

  const row = await db
    .prepare(
      `SELECT m."role" AS role, t."tier" AS tier, t."database_binding" AS binding
         FROM "member" m
         LEFT JOIN "tenant" t ON t."org_id" = m."organizationId"
        WHERE m."userId" = ?1 AND m."organizationId" = ?2
        LIMIT 1`,
    )
    .bind(userId, orgId)
    .first<{ role: string; tier: string | null; binding: string | null }>();
  if (!row) return null;

  const tier: Tier = row.tier === "dedicated" ? "dedicated" : "shared";
  return {
    orgId,
    userId,
    // Better Auth stores roles as text. Anything other than "admin" gets the least rights.
    role: row.role === "admin" ? "admin" : "member",
    tier,
    databaseBinding: tier === "dedicated" && row.binding ? row.binding : "HYPERDRIVE",
  };
}
