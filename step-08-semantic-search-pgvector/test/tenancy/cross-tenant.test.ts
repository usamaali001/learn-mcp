import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db/client";
import { resolveTenantContext } from "../../src/tenant/context";
import { tenantKey } from "../../src/tenant/keys";
import { getOrder } from "../../src/tools/get-order";
import { type TestDatabase, type TestUser, asOwner, callToolAs, ownerQuery, rpcAs, seedUser, setTier } from "../helpers";

/**
 * THE CROSS-TENANT SUITE (instruction 7). Every test acts as one company and tries to reach another's
 * data. A test passes only if the attempt FAILS. Results are recorded in step 7's TENANCY.md.
 *
 * The cast, one company per isolation model:
 * - Alice, admin of Company A: SHARED tier (the shared database, behind row-level security)
 * - Bruno, admin of Company B: DEDICATED tier (its own database, stockroom_enterprise, via HYPERDRIVE_ENTERPRISE)
 * - Cleo, admin of Company C: SHARED tier, A's neighbour in the same tables
 * Each company has the demo sales plus one order only it has: SO-A-ONLY, SO-B-ONLY, SO-C-ONLY.
 */
let alice: TestUser;
let bruno: TestUser;
let cleo: TestUser;

/** Copies the demo sales into a company and adds one order only that company has. */
async function seedCompany(client: Client, orgId: string, orderRef: string): Promise<void> {
  await client.query("SELECT * FROM staging.copy_demo_company($1)", [orgId]);
  await client.query(
    `INSERT INTO public.orders (org_id, order_ref, order_date, customer_id)
     SELECT $1, $2, '2026-11-30', min(customer_id) FROM public.customers WHERE org_id = $1`,
    [orgId, orderRef],
  );
  await client.query(
    `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, o.order_id, min(p.product_id), 7, 1234.50
       FROM public.orders o, public.products p
      WHERE o.org_id = $1 AND o.order_ref = $2 AND p.org_id = $1
      GROUP BY o.order_id`,
    [orgId, orderRef],
  );
}

async function ordersIn(database: TestDatabase, orgId: string): Promise<number> {
  const [row] = await ownerQuery<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1", [orgId], database);
  return row?.n ?? 0;
}

beforeAll(async () => {
  alice = await seedUser("admin");
  bruno = await seedUser("admin");
  cleo = await seedUser("admin");
  await setTier(bruno.orgId, "dedicated");
  await asOwner("shared", async (client) => {
    await seedCompany(client, alice.orgId, "SO-A-ONLY");
    await seedCompany(client, cleo.orgId, "SO-C-ONLY");
  });
  await asOwner("enterprise", (client) => seedCompany(client, bruno.orgId, "SO-B-ONLY"));
}, 90_000);

describe("the tenant router: each company's data lives only in its own database", () => {
  it("puts the dedicated company's rows only in the dedicated database, and the shared ones only in the shared", async () => {
    expect(await ordersIn("enterprise", bruno.orgId)).toBeGreaterThan(100);
    expect(await ordersIn("shared", bruno.orgId)).toBe(0);
    expect(await ordersIn("shared", alice.orgId)).toBeGreaterThan(100);
    expect(await ordersIn("enterprise", alice.orgId)).toBe(0);
  });

  it("routes each company's tool calls to its own database, without the tool knowing which", async () => {
    const tenantB = await resolveTenantContext(env.AUTH_DB, bruno.claims);
    expect(tenantB).toMatchObject({ tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" });
    const [databaseB] = await forTenant(tenantB!, (db) => db.query<{ name: string }>("SELECT current_database() AS name"));
    expect(databaseB?.name).toBe("stockroom_enterprise");

    const tenantA = await resolveTenantContext(env.AUTH_DB, alice.claims);
    const [databaseA] = await forTenant(tenantA!, (db) => db.query<{ name: string }>("SELECT current_database() AS name"));
    expect(databaseA?.name).toBe("neondb");

    // Through the real tool: Bruno sees SO-B-ONLY, which exists only in the dedicated database.
    const b = await callToolAs(bruno, 1, "get_order", { order_ref: "SO-B-ONLY" });
    expect(b.isError, b.content[0]?.text).toBeFalsy();
    expect(b.structuredContent.lines).toEqual([expect.objectContaining({ quantity: 7, unit_price: "1234.50" })]);
  }, 30_000);
});

describe("guessed order IDs", () => {
  const notFoundText = async (user: TestUser, ref: string) => {
    const result = await callToolAs(user, 1, "get_order", { order_ref: ref });
    expect(result.isError, `${ref} must not be shown`).toBe(true);
    return result.content[0]!.text.replace(ref, "<ref>");
  };

  it("refuses another company's order exactly as it refuses an order that doesn't exist", async () => {
    const missing = await notFoundText(alice, "SO-NOPE-9999");
    // A shared neighbour's order (same tables, row-level security) and the dedicated company's order
    // (another database altogether): the same answer as for nothing at all.
    expect(await notFoundText(alice, "SO-C-ONLY")).toBe(missing);
    expect(await notFoundText(alice, "SO-B-ONLY")).toBe(missing);
    expect(await notFoundText(bruno, "SO-A-ONLY")).toBe(missing);
    expect(await notFoundText(cleo, "SO-A-ONLY")).toBe(missing);
  }, 30_000);

  it("never lists another company's order, whatever the filters", async () => {
    const result = await callToolAs(alice, 1, "list_orders", { from: "2026-11-30", to: "2026-11-30", page_size: 50 });
    const refs = result.structuredContent.orders.map((order: { order_ref: string }) => order.order_ref);
    expect(refs).toContain("SO-A-ONLY");
    expect(refs).not.toContain("SO-B-ONLY");
    expect(refs).not.toContain("SO-C-ONLY");
  }, 20_000);

  it("ignores a tool argument that names another company", async () => {
    // No tool declares a company or user field. One sneaked in anyway changes nothing: the company
    // comes only from the token.
    for (const sneaked of [{ org_id: bruno.orgId }, { orgId: cleo.orgId }, { company: cleo.orgId, user_id: cleo.userId }]) {
      const { reply } = await rpcAs(alice, 1, "tools/call", { name: "get_order", arguments: { order_ref: "SO-C-ONLY", ...sneaked } });
      expect(JSON.stringify(reply)).not.toContain("1234.50");
      const listed = await rpcAs(alice, 2, "tools/call", { name: "list_orders", arguments: { from: "2026-11-30", ...sneaked } });
      expect(JSON.stringify(listed.reply)).not.toMatch(/SO-[BC]-ONLY/);
    }
  }, 30_000);

  it("has no tool that accepts a company or user ID", async () => {
    const { reply } = await rpcAs(alice, 1, "tools/list");
    const tools = reply.result?.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[];
    expect(tools.length).toBeGreaterThanOrEqual(13);
    for (const tool of tools) {
      for (const property of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(property, `${tool.name}.${property}`).not.toMatch(/org|company|tenant|user|member_id/i);
      }
    }
  }, 20_000);
});

describe("resource and note URIs", () => {
  it("lists no resources and serves no guessed URI", async () => {
    const listed = await rpcAs(alice, 1, "resources/list");
    expect(listed.reply.result?.resources ?? []).toEqual([]);
    for (const uri of [
      `stockroom://orders/SO-B-ONLY`,
      `note://${bruno.orgId}/1`,
      `notes://org:${cleo.orgId}:notes`,
      `ui://${bruno.orgId}/dashboard`,
    ]) {
      const { reply } = await rpcAs(alice, 2, "resources/read", { uri });
      expect(reply.result?.contents, uri).toBeUndefined();
      expect(JSON.stringify(reply), uri).not.toMatch(/SO-[BC]-ONLY|1234\.50/);
    }
  }, 20_000);

  it("lists no prompts and serves none for a guessed name", async () => {
    const listed = await rpcAs(alice, 1, "prompts/list");
    expect(listed.reply.result?.prompts ?? []).toEqual([]);
    const { reply } = await rpcAs(alice, 2, "prompts/get", { name: "company-b-report", arguments: {} });
    expect(reply.result?.messages).toBeUndefined();
  }, 20_000);
});

describe("KV keys", () => {
  it("keeps each company's cached settings under its own key", async () => {
    await callToolAs(alice, 1, "update_company_settings", { currency: "AED" });
    await callToolAs(alice, 2, "get_company_settings");
    await callToolAs(bruno, 3, "get_company_settings");

    expect(await env.SETTINGS_KV.get(tenantKey(alice, "settings"), "json")).toMatchObject({ currency: "AED" });
    expect(await env.SETTINGS_KV.get(tenantKey(bruno, "settings"), "json")).toMatchObject({ currency: "PKR" });
    expect((await callToolAs(cleo, 4, "get_company_settings")).structuredContent.currency).toBe("PKR");

    // Every key in the namespace starts with a company.
    const { keys } = await env.SETTINGS_KV.list();
    for (const key of keys) expect(key.name).toMatch(/^org:[A-Za-z0-9_.-]+:/);
  }, 30_000);

  it("can't be steered into another company's key", async () => {
    expect(() => tenantKey(alice, `x:org:${bruno.orgId}`)).toThrow();
    // A poisoned entry under B's key never reaches A: A reads only org:<A>:settings.
    await env.SETTINGS_KV.put(tenantKey(bruno, "settings"), JSON.stringify({ currency: "XXX", fiscal_year_start_month: 1, sales_threshold: "1.00", updated_at: null }));
    expect((await callToolAs(alice, 1, "get_company_settings")).structuredContent.currency).toBe("AED");
    await env.SETTINGS_KV.delete(tenantKey(bruno, "settings"));
  }, 20_000);
});

describe("a query with its WHERE clause removed: row-level security still blocks it", () => {
  it("shows a shared-tier company only its own rows, in every business table", async () => {
    const tenantA = await resolveTenantContext(env.AUTH_DB, alice.claims);
    const seen = await forTenant(tenantA!, (db) =>
      db.query<{ org_id: string }>(
        `SELECT org_id FROM public.orders UNION SELECT org_id FROM public.customers UNION SELECT org_id FROM public.products
         UNION SELECT org_id FROM public.order_items UNION SELECT org_id FROM public.company_settings UNION SELECT org_id FROM staging.flat_sales`,
      ),
    );
    expect(seen.map((row) => row.org_id)).toEqual([alice.orgId]);
  }, 20_000);

  it("shows the dedicated company only its own rows, even in its own database", async () => {
    // The dedicated database also holds the demo company's template rows; row-level security hides them.
    const tenantB = await resolveTenantContext(env.AUTH_DB, bruno.claims);
    const seen = await forTenant(tenantB!, (db) => db.query<{ org_id: string }>("SELECT DISTINCT org_id FROM public.orders"));
    expect(seen.map((row) => row.org_id)).toEqual([bruno.orgId]);
  }, 20_000);

  it("finds nothing when get_order's own company check is replaced by another company's ID", async () => {
    // As if a bug passed the wrong company to the query: the transaction is still set to A, so the
    // policies hide C's rows, and the dedicated company's rows aren't in this database at all.
    const tenantA = await resolveTenantContext(env.AUTH_DB, alice.claims);
    expect(await forTenant(tenantA!, (db) => getOrder(db, cleo.orgId, "SO-C-ONLY"))).toBeNull();
    expect(await forTenant(tenantA!, (db) => getOrder(db, bruno.orgId, "SO-B-ONLY"))).toBeNull();
  }, 20_000);

  it("refuses to write a row for another company", async () => {
    const tenantA = await resolveTenantContext(env.AUTH_DB, alice.claims);
    await expect(
      forTenant(
        tenantA!,
        (db) => db.query("INSERT INTO public.company_settings (org_id, currency, updated_by) VALUES ($1, 'EUR', 'x')", [cleo.orgId]),
        { write: true },
      ),
    ).rejects.toThrow(/row-level security/);
  }, 20_000);
});

describe("switching to a company the user doesn't belong to", () => {
  it("refuses a token for another company with 403, on every tool", async () => {
    // Alice's real user ID, with Bruno's (dedicated) or Cleo's (shared) company in the token.
    for (const orgId of [bruno.orgId, cleo.orgId]) {
      const swapped = { ...alice, claims: { ...alice.claims, org_id: orgId } };
      for (const name of ["get_order", "list_orders", "get_company_settings", "list_my_companies"]) {
        const { status } = await rpcAs(swapped, 1, "tools/call", { name, arguments: name === "get_order" ? { order_ref: "SO-B-ONLY" } : {} });
        expect(status, `${name} as ${orgId}`).toBe(403);
      }
      const { status } = await rpcAs(swapped, 2, "tools/list");
      expect(status).toBe(403);
    }
  }, 30_000);

  it("has no tool that switches companies", async () => {
    const { reply } = await rpcAs(alice, 1, "tools/list");
    const names = (reply.result?.tools as { name: string }[]).map((tool) => tool.name);
    expect(names.filter((name) => /switch|set_active|select_company|change_company/.test(name))).toEqual([]);
  }, 20_000);
});

describe("access after removal", () => {
  it("cuts a removed member off from both tiers on the next call", async () => {
    // Gus belongs to A (shared) and B (dedicated) and holds a token for each.
    const gusInA = await seedUser("member", alice.orgId);
    await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'member', ?4)`)
      .bind(`member-gus-b-${Date.now()}`, bruno.orgId, gusInA.userId, new Date().toISOString())
      .run();
    const gusInB = { ...gusInA, orgId: bruno.orgId, claims: { ...gusInA.claims, org_id: bruno.orgId } };
    expect((await callToolAs(gusInB, 1, "get_order", { order_ref: "SO-B-ONLY" })).isError).toBeFalsy();

    // Bruno removes Gus from B. Gus's B token now fails; his A token still works, for A's data only.
    const removed = await callToolAs(bruno, 2, "remove_member", { email: `${gusInA.userId}@example.test` });
    expect(removed.isError, removed.content[0]?.text).toBeFalsy();
    expect((await rpcAs(gusInB, 3, "tools/call", { name: "get_order", arguments: { order_ref: "SO-B-ONLY" } })).status).toBe(403);
    expect((await callToolAs(gusInA, 4, "get_order", { order_ref: "SO-A-ONLY" })).isError).toBeFalsy();
    expect((await callToolAs(gusInA, 5, "get_order", { order_ref: "SO-B-ONLY" })).isError).toBe(true);
  }, 40_000);

  it("takes admin rights away on the next call after a demotion", async () => {
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1`).bind(cleo.userId).run();
    const result = await callToolAs(cleo, 1, "update_company_settings", { currency: "EUR" });
    expect(result.content[0]?.text).toContain("Forbidden (403)");
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'admin' WHERE "userId" = ?1`).bind(cleo.userId).run();
  }, 20_000);
});
