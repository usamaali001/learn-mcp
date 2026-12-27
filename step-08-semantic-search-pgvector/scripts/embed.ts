/**
 * Loads sample sales policies into ONE company and embeds them, with its product descriptions, so the company can
 * search by meaning.
 *
 *   npm run embed:prod -- --email you@example.com --policies company-a   the deployed sign-in database, the step-08 branch
 *   npm run embed -- --email you@example.com --policies company-a        the local sign-in database, the step-08-dev branch
 *   add --company "Acme" if you belong to several companies
 *   add --test-embedder for a run with no token; then set EMBEDDER=test in .dev.vars too, because the question
 *   and the passages must come from the same model
 *
 * 1. Finds the company by email, and the database its tier routes to, exactly as npm run db:seed does.
 * 2. Splits each document of policies/<set>/ into one passage per numbered rule, and embeds the rules.
 * 3. In one transaction, with the company set, replaces those documents and fills in the missing product embeddings.
 *
 * Running it again replaces the same documents: nothing is doubled. Documents with other names are left alone.
 */
import pg from "pg";
import type { Db } from "../src/db/client.ts";
import { embedProducts, prepareDocument, saveDocument } from "../src/search/store.ts";
import { EMAIL, argument, chooseCompany, companiesOf, ownerUrlFor } from "./d1.ts";
import { policySets, readPolicies } from "./policies.ts";
import { chosenEmbedder } from "./workers-ai.ts";

async function main(): Promise<void> {
  const email = argument("--email");
  const set = argument("--policies");
  const local = process.argv.includes("--local");
  if (!email || !EMAIL.test(email)) throw new Error("Give the email you signed up with: npm run embed -- --email you@example.com --policies company-a");
  if (!set) throw new Error(`Say which policies to load with --policies <set>. Choose one of: ${policySets().join(", ")}.`);
  if (!local && process.argv.includes("--test-embedder")) {
    throw new Error("--test-embedder is for the local database only: the deployed Worker searches with the real model and would find nothing.");
  }

  const embedder = chosenEmbedder();
  const policies = readPolicies(set);
  const target = chooseCompany(email, companiesOf(email, local), argument("--company"), local);
  const connectionString = ownerUrlFor(target.database_binding);

  console.log(`Embedding ${policies.length} documents with ${embedder.model}...`);
  const documents = [];
  for (const policy of policies) documents.push(await prepareDocument(policy, embedder));

  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 30_000 });
  client.on("error", (error) => console.error("[embed] connection error", error.name));
  await client.connect();
  try {
    console.log(`Neon: ${new URL(connectionString).hostname}${new URL(connectionString).pathname} (${target.tier ?? "shared"} tier)`);
    console.log(`Loading into "${target.company}" (${target.org_id})...`);
    const db: Db = { query: async (text, values = []) => (await client.query(text, values)).rows };
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [target.org_id]);
      for (const document of documents) {
        const { replaced } = await saveDocument(db, target.org_id, document, "script:embed");
        console.log(`  ${document.documentId.padEnd(14)} ${document.passages.length} rules ${replaced ? "replaced" : "added"}`);
      }
      const products = await embedProducts(db, target.org_id, embedder);
      console.log(`  products       ${products} description(s) embedded`);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    console.log("Done. Ask Claude or ChatGPT a policy question to see it.");
  } finally {
    await client.end().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
