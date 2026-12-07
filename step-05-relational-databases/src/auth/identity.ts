import type { JWTPayload } from "jose";

/** Who is calling, resolved once per request and handed to every tool, resource and prompt. */
export interface Identity {
  /** The signed-in user, from the token's `sub` claim. */
  userId: string;
  /** The company this connection is for, from the token's `org_id` claim, chosen at sign-in. */
  orgId: string;
  /** The user's CURRENT role in that company, read from the database on this request. */
  role: "admin" | "member";
}

/**
 * Turns a VERIFIED access token into an Identity, or null if the user no longer belongs to the company.
 *
 * - The user and company come only from the token, which Better Auth signed and requireMcpAuth has
 *   already checked (signature, issuer, audience, expiry). Nothing the model sends can change them.
 * - The role is looked up in D1's member table on every request rather than trusted from the token,
 *   so removing someone or demoting them takes effect on their very next call, not when the token
 *   expires an hour later.
 */
export async function resolveIdentity(db: D1Database, claims: JWTPayload): Promise<Identity | null> {
  const userId = claims.sub;
  const orgId = claims["org_id"];
  if (typeof userId !== "string" || typeof orgId !== "string") return null;

  const membership = await db
    .prepare(`SELECT "role" FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2 LIMIT 1`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!membership) return null;

  // Better Auth stores roles as text. Anything other than "admin" gets the least rights.
  return { userId, orgId, role: membership.role === "admin" ? "admin" : "member" };
}
