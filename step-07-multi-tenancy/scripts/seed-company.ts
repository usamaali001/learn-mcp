/**
 * Copies the demo company's sales into YOUR company, so the tools have data when you sign in.
 *
 *   npm run db:seed:prod -- --email you@example.com   your company in the deployed sign-in database,
 *                                                     data into the step-07 branch (.env.owner.prod)
 *   npm run db:seed -- --email you@example.com        your company in the local sign-in database
 *                                                     (npm run dev), data into step-07-dev (.env.owner.dev)
 *   add --company "Acme" if you belong to several companies
 *
 * 1. Looks up which company (organization) that email belongs to, in the D1 sign-in database, with a
 *    read-only query through Wrangler. Sign up once (connect Claude or ChatGPT) before running it.
 * 2. Calls staging.copy_demo_company(<company ID>) in Neon (migration 0005), in the database the
 *    company's tier routes to (step 7): DATABASE_URL for a shared-tier company, or its dedicated
 *    database's DEDICATED_DATABASE_URL_<NAME>. Running it twice adds nothing the second time.
 *
 * The company ID comes from the database, never from what you type: the email is only used to find it.
 */
import pg from "pg";
import { EMAIL, argument, chooseCompany, companiesOf, ownerUrlFor } from "./d1.ts";

async function main(): Promise<void> {
  const email = argument("--email");
  const companyName = argument("--company");
  const local = process.argv.includes("--local");

  if (!email || !EMAIL.test(email)) throw new Error("Give the email you signed up with: npm run db:seed -- --email you@example.com");
  const target = chooseCompany(email, companiesOf(email, local), companyName, local);
  // Step 7: the data goes to the database the company's tier routes to, exactly as the Worker's router
  // does: the shared database, or the company's own dedicated one.
  const connectionString = ownerUrlFor(target.database_binding);

  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 30_000 });
  client.on("error", (error) => console.error("[seed] connection error", error));
  await client.connect();
  try {
    console.log(`Neon: ${new URL(connectionString).hostname}${new URL(connectionString).pathname} (${target.tier ?? "shared"} tier)`);
    console.log(`Copying the demo sales into "${target.company}" (${target.org_id})...`);
    // Like the Worker's forTenant(): one transaction, with the company set first (migration 0007).
    // Row-level security is FORCEd on every table, so a script must say which company it acts for too.
    // (The owner role on Neon also has BYPASSRLS, which is how the copy can READ the demo company's
    // rows while it writes yours. That is exactly why the Worker never connects as the owner.)
    await client.query("BEGIN");
    let rows: { table_name: string; rows_added: string }[];
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [target.org_id]);
      ({ rows } = await client.query<{ table_name: string; rows_added: string }>(
        "SELECT table_name, rows_added FROM staging.copy_demo_company($1)",
        [target.org_id],
      ));
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    for (const row of rows) console.log(`  ${row.table_name.padEnd(20)} +${row.rows_added}`);
    console.log("Done. Ask Claude or ChatGPT a sales question to see it.");
  } finally {
    await client.end().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
