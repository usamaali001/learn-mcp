/**
 * Gives the connector role (stockroom_app, made by migration 0006) a new random password on ONE branch,
 * and writes its connection string to a git-ignored file. Run it as the owner, from your computer:
 *
 *   npm run db:connector-password        step-06-dev: writes the local Hyperdrive string into .env, for
 *                                        `npm run dev` (Wrangler reads it there; not .dev.vars, whose
 *                                        lines become variables inside the Worker)
 *   npm run db:connector-password:prod   step-06: writes .env.connector.prod, which you pass to
 *                                        `wrangler hyperdrive create` (see NOTES.md)
 *
 * The password is never printed. Running it again replaces the password, so anything still using the
 * old one (a Hyperdrive config, your .env) must be updated with the new string.
 *
 * The connection string uses Neon's DIRECT host (no "-pooler"): Hyperdrive keeps its own pool of
 * connections, so it should talk to Postgres directly rather than through a second pooler.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

export const CONNECTOR_ROLE = "stockroom_app";
/** wrangler dev reads the Hyperdrive binding's local connection string from this variable. */
export const LOCAL_HYPERDRIVE_VAR = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

/**
 * Sets a new random password for the connector role on the branch `ownerUrl` points at, and returns
 * the connector's connection string to Neon's direct host.
 */
export async function resetConnectorPassword(ownerUrl: string): Promise<string> {
  // 24 random bytes is 192 bits; Neon asks for at least 60. base64url has no characters that need
  // escaping in a URL or in SQL.
  const password = randomBytes(24).toString("base64url");
  const client = new pg.Client({ connectionString: ownerUrl });
  client.on("error", () => {});
  await client.connect();
  try {
    const role = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [CONNECTOR_ROLE]);
    if (role.rowCount === 0) {
      throw new Error(`The role ${CONNECTOR_ROLE} doesn't exist on this branch yet. Run the migrations first.`);
    }
    // ALTER ROLE can't take $1 parameters, so the value is quoted with the driver's own escaping.
    await client.query(`ALTER ROLE ${CONNECTOR_ROLE} WITH PASSWORD ${client.escapeLiteral(password)}`);
  } finally {
    await client.end();
  }

  const url = new URL(ownerUrl);
  url.username = CONNECTOR_ROLE;
  url.password = password;
  url.hostname = url.hostname.replace("-pooler.", ".");
  return url.toString();
}

/** Replaces (or adds) one NAME=value line in a dotenv-style file, keeping every other line. */
function setLine(file: string, name: string, value: string, comment: string): void {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const line = `${name}=${value}`;
  const pattern = new RegExp(`^${name}=.*$`, "m");
  const next = pattern.test(text)
    ? text.replace(pattern, () => line)
    : `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${comment}\n${line}\n`;
  writeFileSync(file, next);
}

async function main(): Promise<void> {
  const ownerUrl = process.env["DATABASE_URL"];
  if (!ownerUrl || ownerUrl.includes("REPLACE_ME")) {
    throw new Error("DATABASE_URL (the owner's address) is not set. See .env.owner.example.");
  }
  const production = process.argv.includes("--prod");
  const connectorUrl = await resetConnectorPassword(ownerUrl);
  const host = new URL(connectorUrl).hostname;

  if (production) {
    setLine(
      ".env.connector.prod",
      "HYPERDRIVE_ORIGIN",
      connectorUrl,
      "# stockroom_app on the step-06 branch (direct host), for `wrangler hyperdrive create`. Never commit it.",
    );
    console.log(`New password set for ${CONNECTOR_ROLE} on ${host}. Its address is in .env.connector.prod.`);
  } else {
    setLine(
      ".env",
      LOCAL_HYPERDRIVE_VAR,
      connectorUrl,
      "# npm run dev: the HYPERDRIVE binding connects as stockroom_app to step-06-dev (set by npm run db:connector-password).",
    );
    console.log(`New password set for ${CONNECTOR_ROLE} on ${host}. .env now has ${LOCAL_HYPERDRIVE_VAR}.`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
