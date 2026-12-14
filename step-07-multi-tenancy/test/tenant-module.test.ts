import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { hyperdriveFor } from "../src/db/client";
import { resolveTenantContext } from "../src/tenant/context";
import { envelopeMatches, tenantEnvelope, tenantKey, tenantObjectName } from "../src/tenant/keys";
import { seedUser, setTier } from "./helpers";

/**
 * The tenant module on its own (instruction 3): the names it builds, the envelope it stamps on
 * background work, the context it resolves, and the router that turns a context into a database.
 */
const a = { orgId: "org-A", userId: "user-1" };
const b = { orgId: "org-B", userId: "user-1" };

describe("tenantKey: every KV key starts with the company", () => {
  it("builds org:<orgId>:<parts>", () => {
    expect(tenantKey(a, "settings")).toBe("org:org-A:settings");
    expect(tenantKey(a, "cache", "sales-2026")).toBe("org:org-A:cache:sales-2026");
  });

  it("gives two companies different keys for the same thing", () => {
    expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
  });

  it("refuses a part that could break out of the company prefix", () => {
    // "x:org:org-B" would make A's key look like one of B's.
    expect(() => tenantKey(a, "x:org:org-B")).toThrow(/Unsafe key part/);
    expect(() => tenantKey(a, "../settings")).toThrow(/Unsafe key part/);
    expect(() => tenantKey(a, "")).toThrow(/Unsafe key part/);
    expect(() => tenantKey({ orgId: "org-A:org-B" }, "settings")).toThrow(/Unsafe company ID/);
  });

  it("refuses a key that is only the company", () => {
    expect(() => tenantKey(a)).toThrow(/at least one part/);
  });
});

describe("tenantObjectName: Durable Object names (step 11)", () => {
  it("is per user within a company by default, or one per company", () => {
    expect(tenantObjectName(a)).toBe("org:org-A:user:user-1");
    expect(tenantObjectName(a, "company")).toBe("org:org-A");
  });

  it("differs for the same user in two companies", () => {
    expect(tenantObjectName(a)).not.toBe(tenantObjectName(b));
  });

  it("refuses an unsafe user ID", () => {
    expect(() => tenantObjectName({ orgId: "org-A", userId: "u:org:org-B" })).toThrow(/Unsafe user ID/);
  });
});

describe("TenantEnvelope: carried by background work (steps 12 to 15)", () => {
  it("carries the company, the user and a request ID", () => {
    const envelope = tenantEnvelope(a, "req-1");
    expect(envelope).toEqual({ orgId: "org-A", userId: "user-1", requestId: "req-1" });
    expect(tenantEnvelope(a).requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("matches only the same company and user when it is handled", () => {
    const envelope = tenantEnvelope(a);
    expect(envelopeMatches(envelope, a)).toBe(true);
    expect(envelopeMatches(envelope, b)).toBe(false);
    expect(envelopeMatches(envelope, { orgId: "org-A", userId: "user-2" })).toBe(false);
  });
});

describe("resolveTenantContext: one context per request, from the token and the database", () => {
  it("reads the role and tier from the database, not the token", async () => {
    const admin = await seedUser("admin");
    expect(await resolveTenantContext(env.AUTH_DB, admin.claims)).toEqual({
      orgId: admin.orgId,
      userId: admin.userId,
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });

    await setTier(admin.orgId, "dedicated");
    expect(await resolveTenantContext(env.AUTH_DB, admin.claims)).toMatchObject({ tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" });
  });

  it("returns null for a token without a user or a company", async () => {
    const admin = await seedUser("admin");
    expect(await resolveTenantContext(env.AUTH_DB, { ...admin.claims, org_id: undefined })).toBeNull();
    expect(await resolveTenantContext(env.AUTH_DB, { ...admin.claims, sub: undefined })).toBeNull();
  });
});

describe("hyperdriveFor: the tenant router fails closed", () => {
  it("routes to the shared or the dedicated binding", () => {
    const shared = hyperdriveFor({ orgId: "x", databaseBinding: "HYPERDRIVE" }).connectionString;
    const dedicated = hyperdriveFor({ orgId: "x", databaseBinding: "HYPERDRIVE_ENTERPRISE" }).connectionString;
    // Compared as true or false, so a failing test never prints a connection string (it holds a password).
    expect(shared === env.HYPERDRIVE.connectionString, "shared binding").toBe(true);
    expect(dedicated === env.HYPERDRIVE_ENTERPRISE.connectionString, "dedicated binding").toBe(true);
    // Two different databases: neondb and stockroom_enterprise.
    expect(new URL(shared).pathname).not.toBe(new URL(dedicated).pathname);
  });

  it("refuses a binding that is not a Hyperdrive config of this Worker", () => {
    // A bad row in the tenant table must stop the request, never fall back to the shared database.
    expect(() => hyperdriveFor({ orgId: "x", databaseBinding: "HYPERDRIVE_MISSING" })).toThrow();
    expect(() => hyperdriveFor({ orgId: "x", databaseBinding: "AUTH_DB" })).toThrow();
    expect(() => hyperdriveFor({ orgId: "x", databaseBinding: "SETTINGS_KV" })).toThrow();
  });
});
