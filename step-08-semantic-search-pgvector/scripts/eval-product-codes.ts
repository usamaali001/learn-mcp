/**
 * Search by words beside search by meaning, for three questions about a product CODE or pack size (lesson 19.14).
 *
 *   npm run eval:codes        the real model (needs .env.ai)
 *   npm run eval:codes:test   the test embedder
 *
 * Our catalog has no SKU column, so the "codes" are the pack sizes people quote: 950g, 5L, 25 bags. It only prints
 * the two result lists side by side; NOTES.md records what we decided from them. Like the question set, it
 * works in one transaction that is rolled back.
 */
import { closeEnough, embedProducts, nearestProducts } from "../src/search/store.ts";
import { thresholdFor } from "../src/search/embedding.ts";
import { evalCompany, withEvalDatabase } from "./eval-database.ts";
import { chosenEmbedder } from "./workers-ai.ts";

const QUESTIONS = [
  { code: "950g", expect: "Black Tea 950g" },
  { code: "5L", expect: "Cooking Oil 5L" },
  { code: "25 bags", expect: "Green Tea 25 bags" },
];

async function main(): Promise<void> {
  const embedder = chosenEmbedder();
  const threshold = thresholdFor(embedder.model, "products");
  const vectors = await embedder.embed(QUESTIONS.map((q) => q.code));
  const orgId = evalCompany("company-a");
  await withEvalDatabase(embedder, async (db) => {
    await db.actAs(orgId);
    await db.query("SELECT * FROM staging.copy_demo_company($1)", [orgId]);
    // Always embed with the model under test, whatever the copied rows carried.
    await db.query("UPDATE public.products SET description_embedding = NULL, embedding_model = NULL WHERE org_id = $1", [orgId]);
    await embedProducts(db, orgId, embedder);
    console.log(`Model ${embedder.model}, threshold ${threshold}`);
    for (const [index, { code, expect }] of QUESTIONS.entries()) {
      // 'simple' keeps every word as it is: the 'english' setting would drop or stem parts of a code.
      const words = await db.query<{ name: string }>(
        `SELECT name FROM public.products
          WHERE org_id = $1 AND to_tsvector('simple', name) @@ plainto_tsquery('simple', $2) ORDER BY name LIMIT 3`,
        [orgId, code],
      );
      const nearest = await nearestProducts(db, orgId, vectors[index]!, embedder.model);
      const kept = closeEnough(nearest, threshold);
      const rank = (names: string[]) => (names.includes(expect) ? `found at ${names.indexOf(expect) + 1}` : "NOT FOUND");
      console.log(`\n"${code}" should find ${expect}`);
      console.log(`  by words:   ${rank(words.map((r) => r.name))}  [${words.map((r) => r.name).join(", ")}]`);
      console.log(`  by meaning: ${rank(kept.map((r) => r.name))}  [nearest: ${nearest.map((r) => `${r.name} ${r.similarity.toFixed(2)}`).join(", ")}]`);
    }
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
