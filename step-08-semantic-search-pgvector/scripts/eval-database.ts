/**
 * A throwaway setting for the evals: two companies with the sample policies, inside ONE transaction that is always
 * rolled back. So an eval can run against step-08-dev, or against CI's empty Postgres, and leave nothing behind.
 */
import pg from "pg";
import type { Db } from "../src/db/client.ts";
import type { Embedder } from "../src/search/embedding.ts";
import { prepareDocument, saveDocument } from "../src/search/store.ts";
import { policySets, readPolicies } from "./policies.ts";

/** The eval's company for a policy set. Not a real company ID: Better Auth's never contain a dash. */
export const evalCompany = (set: string): string => `eval-${set}`;

export interface EvalDb extends Db {
  /** Runs the following queries as this company, as forTenant() does. */
  actAs(orgId: string): Promise<void>;
}

export async function withEvalDatabase<T>(embedder: Embedder, work: (db: EvalDb) => Promise<T>): Promise<T> {
  const connectionString = process.env["DATABASE_URL"];
  if (!connectionString || connectionString.includes("REPLACE_ME")) throw new Error("DATABASE_URL is not set (see env.owner.example).");
  // Embedded before the transaction opens, as the Worker does.
  const prepared = [];
  for (const set of policySets()) {
    for (const policy of readPolicies(set)) prepared.push({ orgId: evalCompany(set), document: await prepareDocument(policy, embedder) });
  }
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 30_000 });
  client.on("error", (error) => console.error("[eval] connection error", error.name));
  await client.connect();
  try {
    await client.query("BEGIN");
    const db: EvalDb = {
      query: async (text, values = []) => (await client.query(text, values)).rows,
      actAs: async (orgId) => void (await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId])),
    };
    for (const { orgId, document } of prepared) {
      await db.actAs(orgId);
      await saveDocument(db, orgId, document, "script:eval");
    }
    return await work(db);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}
