import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import questions from "../evals/retrieval.json";
import { forTenant } from "../src/db/client";
import { toVector } from "../src/search/embedding";
import { MAX_DOCUMENT_CHARS, nearestPassages } from "../src/search/store";
import { testEmbedder } from "../src/search/test-embedder";
import { resolveTenantContext } from "../src/tenant/context";
import { type TestUser, asOwner, callToolAs, ownerQuery, rpcAs, samplePolicies, seedPolicies, seedUser, setTier } from "./helpers";

/**
 * Search by meaning through the real MCP handler, the tenant router and row-level security, with the test embedder.
 *
 * - Alice, admin of Company A: shared tier, policies/company-a (up to 15 percent off)
 * - Amir, a member of Company A
 * - Bruno, admin of Company B: DEDICATED tier, policies/company-b (up to 8 percent off)
 * - Cleo, admin of Company C: shared tier, A's neighbour, with one rule only she has
 * - Dana, admin of Company D: shared tier, no documents and no products
 */
let alice: TestUser;
let amir: TestUser;
let bruno: TestUser;
let cleo: TestUser;
let dana: TestUser;

const search = (user: TestUser, question: string) => callToolAs(user, 1, "search_sales_policy", { question });
type ToolResult = Awaited<ReturnType<typeof callToolAs>>;
const cited = (result: ToolResult) =>
  (result.structuredContent.passages as { document: string; line: number }[]).map((p) => `${p.document}:${p.line}`);

beforeAll(async () => {
  alice = await seedUser("admin");
  amir = await seedUser("member", alice.orgId);
  bruno = await seedUser("admin");
  cleo = await seedUser("admin");
  dana = await seedUser("admin");
  await setTier(bruno.orgId, "dedicated");
  await asOwner("shared", async (client) => {
    await client.query("SELECT * FROM staging.copy_demo_company($1)", [alice.orgId]);
    await seedPolicies(client, alice.orgId, samplePolicies("company-a"));
    await seedPolicies(client, cleo.orgId, [
      { documentId: "gifts", title: "Gift policy", content: "1. A falconry glove is the gift for every loyal customer." },
    ]);
  });
  await asOwner("enterprise", async (client) => {
    await client.query("SELECT * FROM staging.copy_demo_company($1)", [bruno.orgId]);
    await seedPolicies(client, bruno.orgId, samplePolicies("company-b"));
  });
}, 90_000);

describe("the question set, through the tool", () => {
  it.each(questions)("$id", async ({ company, question, expect: expected }) => {
    const result = await search(company === "company-a" ? alice : bruno, question);
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    if (typeof expected === "string") {
      expect(expected).toBe("abstain");
      expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    } else {
      expect(result.structuredContent.abstained).toBe(false);
      expect(cited(result)).toContain(`${expected.document}:${expected.line}`);
    }
  }, 30_000);
});

describe("search_sales_policy", () => {
  it("gives each company its own rule for the same question", async () => {
    const question = "How much can I knock off the price for a regular buyer?";
    const a = await search(alice, question);
    const b = await search(bruno, question);
    expect(a.structuredContent.passages[0].text).toContain("15 percent");
    expect(b.structuredContent.passages[0].text).toContain("8 percent");
    expect(JSON.stringify(a)).not.toContain("8 percent off");
    expect(JSON.stringify(b)).not.toContain("15 percent off");
  }, 30_000);

  it("cites the title, document and line in the text too, for clients that show the model only the text", async () => {
    const result = await search(alice, "Can an opened sack be returned?");
    expect(result.content[0]!.text).toContain("Returns policy (returns, line 5)");
    expect(result.content[0]!.text).toMatch(/cite the document and line/);
  }, 20_000);

  it("abstains without showing the closest rule, and tells the model what to say", async () => {
    const result = await search(alice, "What is the dress code for warehouse staff?");
    expect(result.isError).toBeFalsy(); // an honest "not covered" is an answer, not a fault
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(result.content[0]!.text).toMatch(/don't cover it/);
    expect(result.content[0]!.text).not.toMatch(/line \d/);
  }, 20_000);

  it("says a company has no documents, rather than that its policies don't cover the question", async () => {
    const result = await search(dana, "Can an opened sack be returned?");
    expect(result.structuredContent.abstained).toBe(true);
    expect(result.content[0]!.text).toMatch(/no searchable policy documents/);
    const products = await callToolAs(dana, 2, "find_products", { looking_for: "flour for flatbread" });
    expect(products.structuredContent).toMatchObject({ abstained: true, products: [] });
  }, 20_000);

  it("never compares a question with a vector another model made", async () => {
    // Eve's only passage matches the question word for word, but its vector is marked as another model's.
    const eve = await seedUser("admin");
    const [vector] = await testEmbedder.embed(["Opened sacks cannot be returned."]);
    await asOwner("shared", async (client) => {
      await client.query("INSERT INTO public.policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'returns', 'Returns', 'test')", [eve.orgId]);
      await client.query(
        `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
         VALUES ($1, 'returns', 1, 'Opened sacks cannot be returned.', $2::vector, 'some-other-model')`,
        [eve.orgId, toVector(vector!)],
      );
    });
    expect((await search(eve, "Opened sacks cannot be returned.")).structuredContent).toMatchObject({ abstained: true, passages: [] });
  }, 20_000);
});

describe("one company's search never returns another company's passage", () => {
  it("finds a neighbour's rule only for the neighbour, even word for word", async () => {
    const question = "Is a falconry glove the gift for every loyal customer?";
    expect(cited(await search(cleo, question))).toEqual(["gifts:1"]);
    for (const other of [alice, bruno, dana]) expect(JSON.stringify(await search(other, question))).not.toContain("falconry glove is");
  }, 30_000);

  it("finds nothing when the query is given another company's ID by mistake: row-level security still holds", async () => {
    const tenantA = await resolveTenantContext(env.AUTH_DB, alice.claims);
    const [vector] = await testEmbedder.embed(["A falconry glove is the gift for every loyal customer."]);
    expect(await forTenant(tenantA!, (db) => nearestPassages(db, cleo.orgId, vector!, testEmbedder.model))).toEqual([]);
    // With no company filter at all, A's transaction still sees only A's rows.
    const seen = await forTenant(tenantA!, (db) =>
      db.query<{ org_id: string }>("SELECT org_id FROM public.policy_passages UNION SELECT org_id FROM public.policy_documents"),
    );
    expect(seen).toEqual([{ org_id: alice.orgId }]);
  }, 20_000);

  it("keeps the dedicated company's passages in its own database only", async () => {
    const count = async (database: "shared" | "enterprise") =>
      (await ownerQuery<{ n: number }>("SELECT count(*)::int AS n FROM public.policy_passages WHERE org_id = $1", [bruno.orgId], database))[0]?.n;
    expect(await count("enterprise")).toBe(12);
    expect(await count("shared")).toBe(0);
  }, 20_000);
});

describe("find_products", () => {
  it("finds a product by its description, with what create_order needs", async () => {
    const result = await callToolAs(amir, 1, "find_products", { looking_for: "whole wheat flour for making roti" });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(result.structuredContent.products[0]).toMatchObject({ name: "Chakki Atta 10kg", category: "Flour", list_price: "1520.00" });
  }, 20_000);

  it("abstains when nothing in the catalog fits", async () => {
    const result = await callToolAs(amir, 1, "find_products", { looking_for: "winter tyres for a truck" });
    expect(result.structuredContent).toMatchObject({ abstained: true, products: [] });
    expect(result.content[0]!.text).toMatch(/nothing in the catalog fits/);
  }, 20_000);
});

describe("add_policy_document", () => {
  const storage = {
    document: "cold-storage",
    title: "Cold storage",
    content: "# Cold storage\n\n1. Butter is kept in the freezer.\n2. The freezer is checked every morning.\n\nAsk Omar.",
  };
  const add = (user: TestUser, args: Record<string, unknown>) => callToolAs(user, 1, "add_policy_document", args);

  it("refuses a member with a 403, and saves nothing", async () => {
    const result = await add(amir, storage);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/Forbidden \(403\)/);
    expect(await ownerQuery("SELECT 1 FROM public.policy_documents WHERE org_id = $1 AND document_id = 'cold-storage'", [alice.orgId])).toEqual([]);
  }, 20_000);

  it("adds a document that is searchable at once, for this company only, and reports the skipped lines", async () => {
    const result = await add(alice, storage);
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: "added", skipped_lines: [1, 6] });
    expect(result.structuredContent.rules.map((r: { line: number }) => r.line)).toEqual([3, 4]);
    expect(cited(await search(amir, "Where is butter kept, in the freezer?"))).toContain("cold-storage:3");
    expect(JSON.stringify(await search(cleo, "Where is butter kept, in the freezer?"))).not.toContain("Butter is kept");
  }, 30_000);

  it("replaces the whole earlier version in one go", async () => {
    const result = await add(alice, { ...storage, content: "1. Butter is kept in the fridge." });
    expect(result.structuredContent.status).toBe("replaced");
    const rows = await ownerQuery<{ line: number; content: string }>(
      "SELECT line, content FROM public.policy_passages WHERE org_id = $1 AND document_id = 'cold-storage'",
      [alice.orgId],
    );
    expect(rows).toEqual([{ line: 1, content: "Butter is kept in the fridge." }]);
  }, 30_000);

  it("keeps the earlier version when the new one is refused: too large, or no rules", async () => {
    const tooLarge = await add(alice, { ...storage, content: `1. ${"butter ".repeat(MAX_DOCUMENT_CHARS / 5)}` });
    expect(tooLarge.isError).toBe(true);
    expect(tooLarge.content[0]!.text).toMatch(/limit is 20000.*Nothing was saved/);
    const noRules = await add(alice, { ...storage, content: "Keep the butter cold, please." });
    expect(noRules.content[0]!.text).toMatch(/No rules were found.*Nothing was saved/);
    expect(cited(await search(alice, "Is butter kept in the fridge?"))).toContain("cold-storage:1");
  }, 30_000);

  it("writes into the dedicated company's own database", async () => {
    await add(bruno, storage);
    const where = (database: "shared" | "enterprise") =>
      ownerQuery("SELECT 1 FROM public.policy_documents WHERE org_id = $1 AND document_id = 'cold-storage'", [bruno.orgId], database);
    expect(await where("enterprise")).toHaveLength(1);
    expect(await where("shared")).toHaveLength(0);
  }, 20_000);
});

describe("the new tools' annotations", () => {
  it("marks the searches read-only and the document tool as one that can destroy", async () => {
    const { reply } = await rpcAs(alice, 1, "tools/list");
    const tools = new Map((reply.result?.["tools"] as { name: string; annotations: object }[]).map((tool) => [tool.name, tool.annotations]));
    expect(tools.get("search_sales_policy")).toMatchObject({ readOnlyHint: true });
    expect(tools.get("find_products")).toMatchObject({ readOnlyHint: true });
    expect(tools.get("add_policy_document")).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.size).toBe(16);
  }, 20_000);
});
