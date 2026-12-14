import { env } from "cloudflare:workers";
import { createAuth } from "./create-auth";

/**
 * The Worker's one Better Auth instance, built once when the isolate starts, like the MCP handler.
 * It holds configuration only: every user, session and token lives in D1 (AUTH_DB).
 *
 * BETTER_AUTH_URL is a plain variable (wrangler.jsonc for the deployed Worker, .dev.vars for local).
 * BETTER_AUTH_SECRET is a secret (`wrangler secret put` for the deployed Worker, .dev.vars locally).
 */
export const auth = createAuth({
  database: env.AUTH_DB,
  baseURL: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,
});

/** The URL clients connect to, and the audience every access token must be issued for. */
export const MCP_RESOURCE = `${env.BETTER_AUTH_URL}/mcp`;
