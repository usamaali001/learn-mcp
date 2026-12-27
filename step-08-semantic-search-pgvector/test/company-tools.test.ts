import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantKey } from "../src/tenant/keys";
import { ORIGIN, type TestUser, callToolAs, rpcAs, seedUser } from "./helpers";

/**
 * The company tools of instruction 5: list_my_companies, the settings pair, invite_member and
 * remove_member, and the /invitations page's flow through Better Auth. The cast:
 * - Alice, admin of Company A; Bob, member of A
 * - Carol, admin of Company B
 */
let alice: TestUser;
let bob: TestUser;
let carol: TestUser;
beforeAll(async () => {
  alice = await seedUser("admin");
  bob = await seedUser("member", alice.orgId);
  carol = await seedUser("admin");
});

function worker(path: string, init: RequestInit = {}): Promise<Response> {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }));
}

function post(body: unknown, cookie?: string): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN, ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  };
}

function cookiesFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

describe("list_my_companies", () => {
  it("lists only the caller's own companies, marks the current one, and says how to switch", async () => {
    // Bob also joins Carol's company B. His connection is still for A.
    await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'member', ?4)`)
      .bind(`member-bob-in-b-${Date.now()}`, carol.orgId, bob.userId, new Date().toISOString())
      .run();

    const result = await callToolAs(bob, 1, "list_my_companies");
    expect(result.isError).toBeFalsy();
    const { companies, how_to_switch } = result.structuredContent;
    expect(companies).toHaveLength(2);
    expect(companies[0]).toMatchObject({ current: true, role: "member" });
    expect(companies.filter((c: { current: boolean }) => c.current)).toHaveLength(1);
    expect(how_to_switch).toMatch(/reconnect/i);
    // Names only: no tool takes a company ID, so none is handed to the model.
    expect(JSON.stringify(result)).not.toContain(carol.orgId);

    const alices = await callToolAs(alice, 2, "list_my_companies");
    expect(alices.structuredContent.companies).toHaveLength(1);
  }, 20_000);
});

describe("company settings", () => {
  it("starts with the defaults", async () => {
    const result = await callToolAs(carol, 1, "get_company_settings");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: "0.00", updated_at: null });
  }, 20_000);

  it("refuses a member's update with a 403-style error, and changes nothing", async () => {
    const result = await callToolAs(bob, 1, "update_company_settings", { currency: "USD" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Forbidden (403)");
    expect((await callToolAs(bob, 2, "get_company_settings")).structuredContent.currency).toBe("PKR");
  }, 20_000);

  it("lets an admin change only the fields given, and clears the cached copy", async () => {
    const key = tenantKey(alice, "settings");
    await callToolAs(alice, 1, "get_company_settings");
    expect(await env.SETTINGS_KV.get(key)).not.toBeNull(); // the read filled the cache

    const updated = await callToolAs(alice, 2, "update_company_settings", { currency: "USD", sales_threshold: 50000 });
    expect(updated.isError, updated.content[0]?.text).toBeFalsy();
    expect(updated.structuredContent).toMatchObject({ currency: "USD", fiscal_year_start_month: 7, sales_threshold: "50000.00" });
    expect(await env.SETTINGS_KV.get(key)).toBeNull(); // the update cleared it

    // Bob, in the same company, sees the change at once; Carol's company is untouched.
    expect((await callToolAs(bob, 3, "get_company_settings")).structuredContent.currency).toBe("USD");
    expect((await callToolAs(carol, 4, "get_company_settings")).structuredContent.currency).toBe("PKR");

    const second = await callToolAs(alice, 5, "update_company_settings", { fiscal_year_start_month: 1 });
    expect(second.structuredContent).toMatchObject({ currency: "USD", fiscal_year_start_month: 1, sales_threshold: "50000.00" });
  }, 30_000);

  it("refuses bad values before they reach the database", async () => {
    const bad = await rpcAs(alice, 1, "tools/call", { name: "update_company_settings", arguments: { currency: "usd" } });
    expect(JSON.stringify(bad.reply)).toMatch(/three-letter ISO 4217/);
    const empty = await rpcAs(alice, 2, "tools/call", { name: "update_company_settings", arguments: {} });
    expect(JSON.stringify(empty.reply)).toMatch(/at least one setting/);
  }, 20_000);
});

describe("invite_member and remove_member", () => {
  it("refuses members with a 403-style error", async () => {
    for (const [name, args] of [
      ["invite_member", { email: "someone@example.test" }],
      ["remove_member", { email: `${alice.userId}@example.test` }],
    ] as const) {
      const result = await callToolAs(bob, 1, name, args);
      expect(result.isError, name).toBe(true);
      expect(result.content[0]?.text).toContain("Forbidden (403)");
    }
  }, 20_000);

  it("invites into the caller's company only, and doesn't invite twice", async () => {
    const email = `invitee-${Date.now()}@example.test`;
    const first = await callToolAs(alice, 1, "invite_member", { email: email.toUpperCase() });
    expect(first.isError, first.content[0]?.text).toBeFalsy();
    expect(first.structuredContent).toMatchObject({ email, role: "member", status: "invited" });
    expect(first.structuredContent.accept_url).toMatch(/\/invitations$/);

    const again = await callToolAs(alice, 2, "invite_member", { email });
    expect(again.structuredContent.status).toBe("already_invited");

    const rows = await env.AUTH_DB.prepare(`SELECT "organizationId", "status" FROM "invitation" WHERE "email" = ?1`).bind(email).all();
    expect(rows.results).toEqual([{ organizationId: alice.orgId, status: "pending" }]);
  }, 20_000);

  it("won't invite someone who is already a member", async () => {
    const result = await callToolAs(alice, 1, "invite_member", { email: `${bob.userId}@example.test` });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("already a member");
  }, 20_000);

  it("can't remove the admin themselves, or someone from another company", async () => {
    const self = await callToolAs(alice, 1, "remove_member", { email: `${alice.userId}@example.test` });
    expect(self.content[0]?.text).toContain("can't remove yourself");

    // Carol is real, but in company B: the answer is the same as for an address nobody uses.
    const other = await callToolAs(alice, 2, "remove_member", { email: `${carol.userId}@example.test` });
    const nobody = await callToolAs(alice, 3, "remove_member", { email: "nobody-at-all@example.test" });
    expect(other.isError).toBe(true);
    expect(other.content[0]?.text.replace(`${carol.userId}@example.test`, "X")).toBe(nobody.content[0]?.text.replace("nobody-at-all@example.test", "X"));
    expect((await callToolAs(carol, 4, "get_company_settings")).isError).toBeFalsy(); // Carol unaffected
  }, 20_000);

  it("removes a member, who is refused on their very next call", async () => {
    const frank = await seedUser("member", alice.orgId);
    expect((await callToolAs(frank, 1, "get_company_settings")).isError).toBeFalsy();

    const removed = await callToolAs(alice, 2, "remove_member", { email: `${frank.userId}@example.test` });
    expect(removed.isError, removed.content[0]?.text).toBeFalsy();
    expect(removed.structuredContent).toEqual({ email: `${frank.userId}@example.test`, removed_role: "member" });

    // Frank's token hasn't changed and hasn't expired. The membership check refuses it anyway.
    const { status } = await rpcAs(frank, 3, "tools/call", { name: "get_company_settings", arguments: {} });
    expect(status).toBe(403);
  }, 30_000);
});

describe("accepting an invitation on /invitations (Better Auth's own endpoints)", () => {
  it("accepts only for a signed-in user whose VERIFIED email matches", async () => {
    const email = `nadia-${Date.now()}@example.test`;
    expect((await callToolAs(alice, 1, "invite_member", { email })).isError).toBeFalsy();

    expect((await worker("/invitations")).status).toBe(200);

    // Nadia signs up with the invited address. Signing up doesn't verify it (the server sends no email).
    const signUp = await worker("/api/auth/sign-up/email", post({ name: "Nadia", email, password: "a-long-test-password" }));
    expect(signUp.status, await signUp.clone().text()).toBe(200);
    const cookie = cookiesFrom(signUp);
    const nadia = await env.AUTH_DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?1`).bind(email).first<{ id: string }>();
    const invitation = await env.AUTH_DB.prepare(`SELECT "id" FROM "invitation" WHERE "email" = ?1`).bind(email).first<{ id: string }>();

    // Unverified: refused, both listing and accepting.
    expect((await worker("/api/auth/organization/list-user-invitations", { headers: { Cookie: cookie } })).status).toBe(403);
    const refused = await worker("/api/auth/organization/accept-invitation", post({ invitationId: invitation!.id }, cookie));
    expect(refused.status).toBe(403);

    // Someone ELSE, verified, can't accept Nadia's invitation either.
    const ivan = `ivan-${Date.now()}@example.test`;
    const ivanSignUp = await worker("/api/auth/sign-up/email", post({ name: "Ivan", email: ivan, password: "a-long-test-password" }));
    await env.AUTH_DB.prepare(`UPDATE "user" SET "emailVerified" = 1 WHERE "email" = ?1`).bind(ivan).run();
    const wrongPerson = await worker("/api/auth/organization/accept-invitation", post({ invitationId: invitation!.id }, cookiesFrom(ivanSignUp)));
    expect(wrongPerson.status).toBe(403);

    // The operator verifies Nadia's address (npm run auth:verify-email), and now it works.
    await env.AUTH_DB.prepare(`UPDATE "user" SET "emailVerified" = 1 WHERE "email" = ?1`).bind(email).run();
    const listed = await worker("/api/auth/organization/list-user-invitations", { headers: { Cookie: cookie } });
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { id: string }[]).map((i) => i.id)).toEqual([invitation!.id]);
    const accepted = await worker("/api/auth/organization/accept-invitation", post({ invitationId: invitation!.id }, cookie));
    expect(accepted.status, await accepted.clone().text()).toBe(200);

    const membership = await env.AUTH_DB.prepare(`SELECT "role" FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`)
      .bind(nadia!.id, alice.orgId)
      .first<{ role: string }>();
    expect(membership?.role).toBe("member");
  }, 40_000);
});
