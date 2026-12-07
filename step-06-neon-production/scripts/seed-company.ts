/**
 * Copies the demo company's sales into YOUR company, so the tools have data when you sign in.
 *
 *   npm run db:seed:prod -- --email you@example.com   your company in the deployed sign-in database,
 *                                                     data into the step-06 branch (.env.owner.prod)
 *   npm run db:seed -- --email you@example.com        your company in the local sign-in database
 *                                                     (npm run dev), data into step-06-dev (.env.owner.dev)
 *   add --company "Acme" if you belong to several companies
 *
 * 1. Looks up which company (organization) that email belongs to, in the D1 sign-in database, with a
 *    read-only query through Wrangler. Sign up once (connect Claude or ChatGPT) before running it.
 * 2. Calls staging.copy_demo_company(<company ID>) in Neon (migration 0005), in the branch that
 *    DATABASE_URL points to. Running it twice adds nothing the second time.
 *
 * The company ID comes from the database, never from what you type: the email is only used to find it.
 */
import { execFileSync } from "node:child_process";
import pg from "pg";

const AUTH_DATABASE = "learn-mcp-step-06-auth";
const EMAIL = /^[^@\s'"\\]+@[^@\s'"\\]+$/;

interface Membership {
  org_id: string;
  company: string;
  role: string;
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

/** Asks D1 which companies the email belongs to. */
function companiesOf(email: string, local: boolean): Membership[] {
  // The email is checked against EMAIL above (no quotes or backslashes), so it is safe inside the
  // SQL string. Wrangler is started without a shell, so nothing in it reaches a command line either.
  const sql =
    `SELECT m."organizationId" AS org_id, o."name" AS company, m."role" AS role ` +
    `FROM "member" m JOIN "user" u ON u."id" = m."userId" JOIN "organization" o ON o."id" = m."organizationId" ` +
    `WHERE lower(u."email") = lower('${email}') ORDER BY m."createdAt"`;
  const output = execFileSync(
    "npx",
    ["wrangler", "d1", "execute", AUTH_DATABASE, local ? "--local" : "--remote", "--json", "--command", sql],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  const parsed = JSON.parse(output) as { results: Membership[] }[];
  return parsed[0]?.results ?? [];
}

async function main(): Promise<void> {
  const email = argument("--email");
  const companyName = argument("--company");
  const local = process.argv.includes("--local");
  const connectionString = process.env["DATABASE_URL"];

  if (!email || !EMAIL.test(email)) throw new Error("Give the email you signed up with: npm run db:seed -- --email you@example.com");
  if (!connectionString || connectionString.includes("REPLACE_ME")) throw new Error("DATABASE_URL is not set: see env.owner.example (.env.owner.dev or .env.owner.prod).");

  const memberships = companiesOf(email, local);
  if (memberships.length === 0) {
    throw new Error(`No account with the email ${email} in the ${local ? "local" : "deployed"} sign-in database. Sign up first by connecting Claude or ChatGPT.`);
  }
  const chosen = companyName ? memberships.filter((m) => m.company === companyName || m.org_id === companyName) : memberships;
  if (chosen.length !== 1) {
    const list = memberships.map((m) => `  "${m.company}" (${m.role})`).join("\n");
    throw new Error(`${email} belongs to ${memberships.length} companies. Pick one with --company "<name>":\n${list}`);
  }
  const target = chosen[0]!;

  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 30_000 });
  client.on("error", (error) => console.error("[seed] connection error", error));
  await client.connect();
  try {
    console.log(`Neon: ${new URL(connectionString).hostname}`);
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
