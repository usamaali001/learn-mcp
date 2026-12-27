/**
 * Does a policy search use the vector index? (step 8, instruction 8)
 *
 *   npm run search:plan
 *
 * 1. The real table with the two sample companies, in a transaction that is rolled back: the plan Postgres picks.
 * 2. A TEMPORARY table with made-up vectors, in a transaction that is also rolled back: the same query for a small company
 *    and for a big one, with and without the index, with the time, the recall and the storage.
 *
 * It calls no model: the vectors of part 2 are random, so only the plans, times and sizes mean anything.
 */
import pg from "pg";
import { EMBEDDING_DIMENSIONS, toVector } from "../src/search/embedding.ts";
import { testEmbedder } from "../src/search/test-embedder.ts";
import { evalCompany, withEvalDatabase } from "./eval-database.ts";

const BIG = 6_000;
const SMALL = 12;

/** The lines of a plan that say HOW the rows were found, and the time. */
const summary = (rows: { "QUERY PLAN": string }[]) =>
  rows.map((row) => row["QUERY PLAN"]).filter((line) => /Scan|Sort Key|Execution Time/.test(line)).map((line) => `    ${line.trim().slice(0, 110)}`).join("\n");

async function realTable(): Promise<void> {
  const [vector] = await testEmbedder.embed(["Can an opened sack be returned?"]);
  await withEvalDatabase(testEmbedder, async (db) => {
    const orgId = evalCompany("company-a");
    await db.actAs(orgId);
    const rows = await db.query<{ "QUERY PLAN": string }>(
      `EXPLAIN ANALYZE SELECT document_id, line FROM public.policy_passages
        WHERE org_id = $1 AND embedding_model = $3 ORDER BY embedding <=> $2::vector LIMIT 3`,
      [orgId, toVector(vector!), testEmbedder.model],
    );
    console.log("1. The real table, 12 passages per company:");
    console.log(summary(rows));
  });
}

async function madeUpTable(): Promise<void> {
  const client = new pg.Client({ connectionString: process.env["DATABASE_URL"], connectionTimeoutMillis: 30_000 });
  client.on("error", (error) => console.error("[plan] connection error", error.name));
  await client.connect();
  try {
    // One transaction, rolled back, with SET LOCAL. Neon's pooled address shares its connections, so a temporary
    // table or a plain SET would stay behind in a connection that the next program gets.
    await client.query("BEGIN");
    await client.query("CREATE TEMP TABLE plan_passages (org_id text, line int, embedding vector(1024), PRIMARY KEY (org_id, line))");
    const fill = (org: string, count: number) =>
      client.query(
        `INSERT INTO plan_passages SELECT $1, n, (SELECT array_agg(random() - 0.5) FROM generate_series(1, $3::int) WHERE n > 0)::vector -- "n > 0" makes it new for each row
           FROM generate_series(1, $2::int) AS n`,
        [org, count, EMBEDDING_DIMENSIONS],
      );
    await fill("big", BIG);
    await fill("small", SMALL);
    await client.query("ANALYZE plan_passages");
    const { rows: [probe] } = await client.query<{ v: string }>("SELECT (SELECT array_agg(random() - 0.5) FROM generate_series(1, $1::int))::vector::text AS v", [
      EMBEDDING_DIMENSIONS,
    ]);
    const search = "SELECT line FROM plan_passages WHERE org_id = $1 ORDER BY embedding <=> $2::vector LIMIT 3";
    const run = async (label: string, org: string) => {
      // Once to warm the cache, so the times compare the plans and not the disk.
      const { rows: found } = await client.query<{ line: number }>(search, [org, probe!.v]);
      const { rows } = await client.query(`EXPLAIN ANALYZE ${search}`, [org, probe!.v]);
      console.log(`  ${label}: ${found.length} result(s)\n${summary(rows)}`);
      return found.map((row) => row.line);
    };

    console.log(`\n2. A temporary table: "big" has ${BIG} passages, "small" has ${SMALL}. Before the index:`);
    const exact = await run("big", "big");
    const exactSmall = await run("small", "small");

    const started = Date.now();
    await client.query("CREATE INDEX plan_passages_hnsw ON plan_passages USING hnsw (embedding vector_cosine_ops)");
    console.log(`\n   After CREATE INDEX ... USING hnsw (${((Date.now() - started) / 1000).toFixed(0)} s to build):`);
    const indexed = await run("big", "big");
    await run("small", "small");
    console.log(`   The index found ${indexed.filter((line) => exact.includes(line)).length} of big's true top 3. Random vectors are the hardest case for it.`);

    // What would happen to a small company if Postgres DID use the index for it.
    await client.query("SET LOCAL enable_seqscan = off; SET LOCAL enable_bitmapscan = off; SET LOCAL enable_sort = off");
    console.log("\n   Small company, pushed onto the index (the filter runs after it):");
    const off = await run("iterative_scan off", "small");
    await client.query("SET LOCAL hnsw.iterative_scan = 'strict_order'");
    const on = await run("iterative_scan strict_order", "small");
    const right = (found: number[]) => found.filter((line) => exactSmall.includes(line)).length;
    console.log(`   Right answers: ${right(off)} of 3 with it off, ${right(on)} of 3 with it on.`);

    const { rows: [size] } = await client.query<{ data: string; hnsw: string }>(
      "SELECT pg_table_size('plan_passages') AS data, pg_relation_size('plan_passages_hnsw') AS hnsw",
    );
    const perThousand = (bytes: string) => `${(Number(bytes) / (BIG + SMALL) / 1024 * 1000 / 1024).toFixed(1)} MB`;
    console.log(`\n   Storage per 1,000 passages: ${perThousand(size!.data)} for the rows and vectors, ${perThousand(size!.hnsw)} for the index.`);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

realTable()
  .then(madeUpTable)
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
