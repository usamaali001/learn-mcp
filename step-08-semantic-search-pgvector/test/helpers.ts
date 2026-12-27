import { env } from "cloudflare:workers";
import type { JWTPayload } from "jose";
import { Client, type QueryResultRow, types as pgTypes } from "pg";
import type { Db } from "../src/db/client";
import { serveMcp } from "../src/index";
import { type PolicyDocument, embedProducts, prepareDocument, saveDocument } from "../src/search/store";
import { testEmbedder } from "../src/search/test-embedder";

// The 2026-07-28 spec has no handshake: every request carries its protocol version and the client's
// capabilities in params._meta, and the routing headers must match the body.
export const PROTOCOL_VERSION = "2026-07-28";
export const ORIGIN = "http://localhost:8787";

function envelope() {
  return {
    "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
  };
}

/** One MCP request. Mcp-Name mirrors params.name (tools/call, prompts/get) or params.uri (resources/read). */
export function mcpRequest(id: number, method: string, params: Record<string, unknown>, extraHeaders: Record<string, string> = {}): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    // The handler rejects requests without an allowed Host (DNS-rebinding protection).
    Host: "localhost:8787",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
    ...extraHeaders,
  };
  const name = typeof params["name"] === "string" ? params["name"] : typeof params["uri"] === "string" ? params["uri"] : undefined;
  if (name !== undefined) headers["Mcp-Name"] = name;
  return new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: envelope() } }),
  });
}

/** A JSON-RPC reply: a result, or an error. */
export interface Reply {
  id: number;
  result?: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- each test reads its own result shape
  error?: { code: number; message: string };
}

/** The handler may answer with plain JSON or as a one-message event stream; read either. */
export async function readJsonRpc(response: Response): Promise<Reply> {
  const text = await response.text();
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .join("");
    return JSON.parse(data);
  }
  return JSON.parse(text);
}

/** A test user in a test company, created straight in D1 (the full sign-up flow is in auth.test.ts). */
export interface TestUser {
  userId: string;
  orgId: string;
  /** The claims a verified access token for this user and company would carry. */
  claims: JWTPayload;
}

let counter = 0;

/** Adds a user to a company with a role. Pass orgId to join an existing company, or leave it out for a new one. */
export async function seedUser(role: "admin" | "member", orgId?: string): Promise<TestUser> {
  counter += 1;
  // Random, not the time: the test files run side by side and share one Neon branch, so two of them starting
  // in the same millisecond once made the SAME company ID and saw each other's rows (see NOTES.md).
  const suffix = `${crypto.randomUUID()}-${counter}`;
  const userId = `user-${suffix}`;
  const now = new Date().toISOString();
  const company = orgId ?? `org-${suffix}`;
  const statements = [
    env.AUTH_DB.prepare(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?1, ?2, ?3, 0, ?4, ?4)`,
    ).bind(userId, `Test ${role} ${counter}`, `${userId}@example.test`, now),
  ];
  if (!orgId) {
    statements.push(
      env.AUTH_DB.prepare(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?1, ?2, ?3, ?4)`).bind(
        company,
        `Company ${counter}`,
        company,
        now,
      ),
    );
  }
  statements.push(
    env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)`).bind(
      `member-${suffix}`,
      company,
      userId,
      role,
      now,
    ),
  );
  await env.AUTH_DB.batch(statements);
  return { userId, orgId: company, claims: { sub: userId, org_id: company, azp: "test-client", scope: "openid" } };
}

/**
 * Sends one MCP request as `user`, as if their token had already been verified. It goes through
 * serveMcp, so the membership and role are looked up in D1 exactly as in production.
 */
export async function rpcAs(user: TestUser, id: number, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; reply: Reply }> {
  const response = await serveMcp(mcpRequest(id, method, params), user.claims);
  if (response.status !== 200) return { status: response.status, reply: (await response.json()) as Reply };
  return { status: 200, reply: await readJsonRpc(response) };
}

/** Calls a tool as `user` and returns the JSON-RPC result. */
export async function callToolAs(user: TestUser, id: number, name: string, args: Record<string, unknown> = {}) {
  const { status, reply } = await rpcAs(user, id, "tools/call", { name, arguments: args });
  if (status !== 200 || !reply.result) throw new Error(`tools/call ${name} failed: ${status} ${JSON.stringify(reply)}`);
  return reply.result as { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- each test reads its own shape
}

/**
 * Reads as the OWNER role, in a read-only transaction that is always rolled back. `database` picks the
 * shared database (the default) or the dedicated enterprise one (step 7). For tests about the
 * schema itself (the 1NF and 2NF lesson tables, the migration log), which the Worker's connector role
 * may not read. Dates stay text ("2026-07-01"), as the Worker's own connection returns them.
 */
export async function ownerQuery<Row extends QueryResultRow>(sql: string, values: unknown[] = [], database: TestDatabase = "shared"): Promise<Row[]> {
  const client = new Client({
    connectionString: ownerUrl(database),
    types: {
      getTypeParser: ((oid: number, format?: "text" | "binary") =>
        oid === 1082 ? (value: string) => value : pgTypes.getTypeParser(oid, format)) as typeof pgTypes.getTypeParser,
    },
  });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    return (await client.query<Row>(sql, values)).rows;
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

/** The two tenant databases on the test branch (step 7): the shared one, and one dedicated database. */
export type TestDatabase = "shared" | "enterprise";

function ownerUrl(database: TestDatabase): string {
  return database === "enterprise" ? env.TEST_OWNER_ENTERPRISE_DATABASE_URL : env.TEST_OWNER_DATABASE_URL;
}

/**
 * Writes as the OWNER in one committed transaction, for test setup (seeding a company's data). The
 * owner bypasses row-level security, which is exactly why only tests and scripts ever connect as it.
 */
export async function asOwner(database: TestDatabase, work: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client({ connectionString: ownerUrl(database) });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    await work(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

/**
 * Puts a company on a tier, as `npm run tenant:set-tier` does: its row in D1's tenant table. The Worker
 * reads it on the company's next request.
 */
export async function setTier(orgId: string, tier: "shared" | "dedicated", binding = tier === "dedicated" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE"): Promise<void> {
  await env.AUTH_DB.prepare(
    `INSERT INTO "tenant" ("org_id", "tier", "database_binding") VALUES (?1, ?2, ?3)
     ON CONFLICT ("org_id") DO UPDATE SET "tier" = excluded."tier", "database_binding" = excluded."database_binding"`,
  )
    .bind(orgId, tier, binding)
    .run();
}

// The sample policies of policies/<set>/, read when the tests are bundled (the Workers runtime has no file system).
const POLICY_FILES = import.meta.glob<string>("../policies/*/*.md", { query: "?raw", import: "default", eager: true });

/** The documents of one policy set, as scripts/policies.ts reads them. */
export function samplePolicies(set: "company-a" | "company-b"): PolicyDocument[] {
  return Object.entries(POLICY_FILES)
    .filter(([path]) => path.includes(`/policies/${set}/`))
    .map(([path, content]) => ({
      documentId: path.slice(path.lastIndexOf("/") + 1, -".md".length),
      title: /^#\s+(.+)$/m.exec(content)?.[1]?.trim() ?? "",
      content,
    }));
}

/** A plain pg client as the Db our query functions take. */
export function dbOf(client: Client): Db {
  return { query: async <Row extends QueryResultRow>(text: string, values: unknown[] = []) => (await client.query<Row>(text, values)).rows };
}

/** Gives a company policy documents and embeds its products, as `npm run embed` does, with the test embedder. */
export async function seedPolicies(client: Client, orgId: string, documents: PolicyDocument[]): Promise<void> {
  const db = dbOf(client);
  for (const document of documents) await saveDocument(db, orgId, await prepareDocument(document, testEmbedder), "test");
  await embedProducts(db, orgId, testEmbedder);
}
