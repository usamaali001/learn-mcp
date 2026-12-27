import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type TestUser, callToolAs, rpcAs, seedUser } from "./helpers";

/**
 * Who may see and do what. The cast:
 * - Alice, admin of Company A
 * - Bob, member of the SAME company A
 * - Carol, admin of a DIFFERENT company B
 */
let alice: TestUser;
let bob: TestUser;
let carol: TestUser;
beforeAll(async () => {
  alice = await seedUser("admin");
  bob = await seedUser("member", alice.orgId);
  carol = await seedUser("admin");
});

// The sales tools (instruction 6) add their own cross-company tests: every query is scoped to the
// caller's company. These tests cover who may call what.
describe("admin-only list_company_members", () => {
  it("lists the admin's own company, and only that company", async () => {
    const result = await callToolAs(alice, 1, "list_company_members");
    expect(result.isError).toBeFalsy();
    const ids = result.structuredContent.members.map((m: { email: string }) => m.email);
    expect(ids).toEqual(expect.arrayContaining([`${alice.userId}@example.test`, `${bob.userId}@example.test`]));
    expect(ids).not.toContain(`${carol.userId}@example.test`);
    expect(result.structuredContent.members[0]).toMatchObject({ role: "admin" });
  }, 20_000);

  it("refuses a member with a clear 403-style error", async () => {
    const result = await callToolAs(bob, 1, "list_company_members");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Forbidden (403)");
    expect(JSON.stringify(result)).not.toContain("@example.test");
  }, 20_000);
});

describe("role and membership are re-checked on every request", () => {
  it("takes effect on the very next call after a demotion", async () => {
    const dave = await seedUser("admin");
    expect((await callToolAs(dave, 1, "list_company_members")).isError).toBeFalsy();

    // Demote Dave in the database. His token is unchanged and still valid.
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1`).bind(dave.userId).run();
    const after = await callToolAs(dave, 2, "list_company_members");
    expect(after.isError).toBe(true);
    expect(after.content[0].text).toContain("Forbidden (403)");
  }, 20_000);

  it("refuses every call once the user is removed from the company", async () => {
    const erin = await seedUser("member");
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1`).bind(erin.userId).run();
    const { status, reply } = await rpcAs(erin, 1, "tools/call", { name: "list_company_members", arguments: {} });
    expect(status).toBe(403);
    expect(reply.error?.message).toContain("not a member of this company");
  }, 20_000);

  it("refuses a token whose company the user never belonged to", async () => {
    // Carol's real user ID, but Alice's company: as if someone forged or swapped the org_id claim.
    const swapped = { ...carol, claims: { ...carol.claims, org_id: alice.orgId } };
    const { status } = await rpcAs(swapped, 1, "tools/call", { name: "list_company_members", arguments: {} });
    expect(status).toBe(403);
  }, 20_000);
});
