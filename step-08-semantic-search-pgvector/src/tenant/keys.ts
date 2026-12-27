import type { TenantContext } from "./context";

/**
 * Tenant-scoped names: every name the server stores or sends starts with the company, built HERE and
 * nowhere else (book lesson 18.12). Row-level security protects rows in Neon, but a KV key, a Durable
 * Object, a queue message or a log line has no policy. If two companies could ever produce the same
 * name, one would read or overwrite the other's entry. Starting every name with `org:<orgId>:` makes
 * that impossible, as long as every name goes through these helpers.
 *
 *   tenantKey(ctx, "settings")           org:<orgId>:settings                  (Workers KV, step 7)
 *   tenantObjectName(ctx)                org:<orgId>:user:<userId>             (Durable Objects, step 11)
 *   tenantObjectName(ctx, "company")     org:<orgId>                           (company-wide state)
 *   tenantEnvelope(ctx)                  { orgId, userId, requestId }          (queues, Workflows, tasks
 *                                                                              and events, steps 12 to 15)
 */

// IDs from Better Auth and the key parts we choose ourselves are letters, digits, `_`, `-` and `.`.
// No `:`, so a part can never close the company prefix and start another company's ("x:org:B").
const SAFE_ID = /^[A-Za-z0-9_.-]{1,128}$/;

function checked(kind: string, value: string): string {
  if (!SAFE_ID.test(value)) throw new Error(`Unsafe ${kind} in a tenant-scoped name: only letters, digits, _ - and . are allowed.`);
  return value;
}

/** A Workers KV key (or cache key) that belongs to the caller's company. */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
  return [`org:${checked("company ID", ctx.orgId)}`, ...parts.map((part) => checked("key part", part))].join(":");
}

/**
 * A Durable Object name: per user within a company by default, or one per company. Always derived from
 * the VERIFIED context, never from tool input, so a model can't address another company's object.
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  const company = `org:${checked("company ID", ctx.orgId)}`;
  return scope === "company" ? company : `${company}:user:${checked("user ID", ctx.userId)}`;
}

/**
 * What every piece of background work carries: a queue message, a Workflow run's params, a task or an
 * event. The handler that picks it up later re-checks it (the user may have been removed since).
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  /** Ties the background work back to the request that started it, in logs and traces. */
  requestId: string;
}

export function tenantEnvelope(ctx: Pick<TenantContext, "orgId" | "userId">, requestId: string = crypto.randomUUID()): TenantEnvelope {
  return { orgId: checked("company ID", ctx.orgId), userId: checked("user ID", ctx.userId), requestId };
}

/** True only when the envelope was made for exactly this company and user. */
export function envelopeMatches(envelope: TenantEnvelope, ctx: Pick<TenantContext, "orgId" | "userId">): boolean {
  return envelope.orgId === ctx.orgId && envelope.userId === ctx.userId;
}
