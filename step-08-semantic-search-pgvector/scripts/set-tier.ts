/**
 * Puts a company on the shared tier or on a dedicated database (step 7): writes its row in the D1
 * `tenant` table, which src/tenant/context.ts reads on every request to route the company's queries.
 *
 *   npm run tenant:set-tier:prod -- --email admin@acme.example --tier dedicated --database enterprise
 *   npm run tenant:set-tier:prod -- --email admin@acme.example --tier shared
 *   npm run tenant:set-tier -- ...                            the same, on the local sign-in database
 *   add --company "Acme" if that email belongs to several companies
 *
 * --database names a dedicated database you have already set up, all three parts with the same NAME:
 *   - DEDICATED_DATABASE_URL_<NAME> in .env.owner.prod / .env.owner.dev (the owner's address, for migrations)
 *   - a Hyperdrive config for it, bound as HYPERDRIVE_<NAME> in wrangler.jsonc (deployed again)
 *   - the migrations applied to it (npm run db:migrate walks every tenant database)
 *
 * IT DOES NOT MOVE DATA. If the company already has rows in the database it would leave, the script
 * refuses: after the switch those rows would be invisible to the company, and copying a live company
 * between databases is a planned migration of its own (see step 7's TENANCY.md, "Changing a company's tier").
 * The simple, safe order is: set the tier first, then seed or start using the company.
 */
import pg from "pg";
import { EMAIL, argument, chooseCompany, companiesOf, d1, ownerUrlFor } from "./d1.ts";

const NAME = /^[A-Z0-9_]{1,40}$/;

/** How many orders the company has in a database (as the owner, with the company set like the Worker). */
async function ordersIn(url: string, orgId: string): Promise<number> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 30_000 });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1", [orgId]);
    await client.query("ROLLBACK");
    return result.rows[0]?.n ?? 0;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const email = argument("--email");
  const tier = argument("--tier");
  const database = argument("--database")?.toUpperCase();
  const local = process.argv.includes("--local");

  if (!email || !EMAIL.test(email)) throw new Error("Give the email of a member of the company: --email admin@acme.example");
  if (tier !== "shared" && tier !== "dedicated") throw new Error("Give --tier shared or --tier dedicated.");
  if (tier === "dedicated" && (!database || !NAME.test(database))) {
    throw new Error("A dedicated company needs --database <NAME>, matching DEDICATED_DATABASE_URL_<NAME> and the HYPERDRIVE_<NAME> binding.");
  }
  const binding = tier === "dedicated" ? `HYPERDRIVE_${database}` : "HYPERDRIVE";

  const company = chooseCompany(email, companiesOf(email, local), argument("--company"), local);
  const from = company.database_binding ?? "HYPERDRIVE";
  if (from === binding) {
    console.log(`"${company.company}" is already on ${tier} (${binding}). Nothing to do.`);
    return;
  }

  // Both databases must be reachable (this also checks the target's address is set), and the company
  // must have no data where it is now: the script never strands a company's rows.
  const target = ownerUrlFor(binding);
  const left = await ordersIn(ownerUrlFor(from), company.org_id);
  if (left > 0) {
    throw new Error(
      `"${company.company}" has ${left} order(s) in its current database (${from}). Switching would hide them from the company. ` +
        "Moving a live company's data is a planned migration (step 7's TENANCY.md, \"Changing a company's tier\"); this script won't do it.",
    );
  }
  await ordersIn(target, company.org_id);

  // org_id comes from D1 itself (not typed), and binding and tier passed the checks above.
  d1(
    `INSERT INTO "tenant" ("org_id", "tier", "database_binding") VALUES ('${company.org_id}', '${tier}', '${binding}') ` +
      `ON CONFLICT ("org_id") DO UPDATE SET "tier" = excluded."tier", "database_binding" = excluded."database_binding"`,
    local,
  );
  console.log(`"${company.company}" is now ${tier}: its queries go through ${binding} (${new URL(target).pathname.slice(1)}).`);
  console.log("It takes effect on the company's next request. Seed it with npm run db:seed if it needs demo data.");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
