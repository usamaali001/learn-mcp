/**
 * The operator scripts' one way to reach the D1 sign-in database: Wrangler, started without a shell.
 *
 * Values are put into the SQL only after a strict pattern check (see EMAIL and SAFE_NAME), because
 * `wrangler d1 execute --command` takes no parameters. Nothing a person types reaches a command line.
 */
import { execFileSync } from "node:child_process";

export const AUTH_DATABASE = "learn-mcp-step-07-auth";
/** An email with no quotes, backslashes or spaces: safe to put inside a SQL string literal. */
export const EMAIL = /^[^@\s'"\\]+@[^@\s'"\\]+$/;

export interface Membership {
  org_id: string;
  company: string;
  role: string;
  /** From the tenant table (step 7); null means the default: the shared tier. */
  tier: "shared" | "dedicated" | null;
  database_binding: string | null;
}

export function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

/** Runs one SQL statement on the local (npm run dev) or deployed sign-in database. */
export function d1<Row>(sql: string, local: boolean): Row[] {
  const output = execFileSync(
    "npx",
    ["wrangler", "d1", "execute", AUTH_DATABASE, local ? "--local" : "--remote", "--json", "--command", sql],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  const parsed = JSON.parse(output) as { results: Row[] }[];
  return parsed[0]?.results ?? [];
}

/** Every company the email belongs to, with its tier. The email must already have passed EMAIL. */
export function companiesOf(email: string, local: boolean): Membership[] {
  if (!EMAIL.test(email)) throw new Error(`Not a usable email address: ${email}`);
  return d1<Membership>(
    `SELECT m."organizationId" AS org_id, o."name" AS company, m."role" AS role, t."tier" AS tier, t."database_binding" AS database_binding ` +
      `FROM "member" m JOIN "user" u ON u."id" = m."userId" JOIN "organization" o ON o."id" = m."organizationId" ` +
      `LEFT JOIN "tenant" t ON t."org_id" = m."organizationId" ` +
      `WHERE lower(u."email") = lower('${email}') ORDER BY m."createdAt"`,
    local,
  );
}

/** Picks one company: the only one, or the one named with --company. */
export function chooseCompany(email: string, memberships: Membership[], companyName: string | undefined, local: boolean): Membership {
  if (memberships.length === 0) {
    throw new Error(`No account with the email ${email} in the ${local ? "local" : "deployed"} sign-in database. Sign up first by connecting Claude or ChatGPT.`);
  }
  const chosen = companyName ? memberships.filter((m) => m.company === companyName || m.org_id === companyName) : memberships;
  if (chosen.length !== 1) {
    const list = memberships.map((m) => `  "${m.company}" (${m.role}, ${m.tier ?? "shared"})`).join("\n");
    throw new Error(`${email} belongs to ${memberships.length} companies. Pick one with --company "<name>":\n${list}`);
  }
  return chosen[0]!;
}

/**
 * The owner's address for the database a company's tier routes to: DATABASE_URL for HYPERDRIVE (shared),
 * DEDICATED_DATABASE_URL_<NAME> for HYPERDRIVE_<NAME>. The same mapping as scripts/migrate.ts.
 */
export function ownerUrlFor(binding: string | null): string {
  const name = binding && binding !== "HYPERDRIVE" ? `DEDICATED_DATABASE_URL_${binding.replace(/^HYPERDRIVE_/, "")}` : "DATABASE_URL";
  const url = process.env[name];
  if (!url || url.includes("REPLACE_ME")) throw new Error(`${name} is not set: see env.owner.example (.env.owner.dev or .env.owner.prod).`);
  return url;
}
