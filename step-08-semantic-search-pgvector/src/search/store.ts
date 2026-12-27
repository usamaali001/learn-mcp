import type { Db } from "../db/client.ts";
import { type Embedder, toVector } from "./embedding.ts";
import { splitIntoPassages } from "./passages.ts";

/**
 * The SQL behind search by meaning: saving a document's passages, and finding the nearest ones. The tools, the
 * embed script, the evals and the tests all use these same functions.
 *
 * Every query filters by the company itself AND runs inside forTenant()'s transaction, where row-level
 * security enforces the same rule. The query check (test/query-check.test.ts) runs them without row-level
 * security, to prove the filter alone also holds.
 */

/** How many passages or products a search looks at. Three keeps the answer short and easy to check. */
export const TOP = 3;

export interface PolicyDocument {
  documentId: string;
  title: string;
  content: string;
}

/** Limits for one document. A policy is short; anything longer should be split into several documents. */
export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_RULES = 50;
export const MAX_RULE_CHARS = 1_000;

/** A document that can't be stored as it is, with a reason the user can act on. */
export class DocumentRejected extends Error {}

export interface PreparedDocument {
  documentId: string;
  title: string;
  model: string;
  passages: { line: number; content: string; vector: string }[];
  skippedLines: number[];
}

/**
 * Splits a document into rules and embeds each one. This calls the model, so it runs BEFORE any transaction is
 * open: a slow model must never hold a database connection.
 */
export async function prepareDocument(document: PolicyDocument, embedder: Embedder): Promise<PreparedDocument> {
  if (document.content.length > MAX_DOCUMENT_CHARS) {
    throw new DocumentRejected(
      `The document has ${document.content.length} characters and the limit is ${MAX_DOCUMENT_CHARS}. Split it into several documents, one per subject.`,
    );
  }
  const { passages, skippedLines } = splitIntoPassages(document.content);
  if (passages.length === 0) {
    throw new DocumentRejected('No rules were found. Put each rule on its own numbered line, such as "1. Opened goods cannot be returned."');
  }
  if (passages.length > MAX_RULES) {
    throw new DocumentRejected(`The document has ${passages.length} rules and the limit is ${MAX_RULES}. Split it into several documents, one per subject.`);
  }
  const long = passages.find((passage) => passage.content.length > MAX_RULE_CHARS);
  if (long) {
    throw new DocumentRejected(`The rule on line ${long.line} has ${long.content.length} characters and the limit is ${MAX_RULE_CHARS}. Split it into shorter rules.`);
  }
  const vectors = await embedder.embed(passages.map((passage) => passage.content));
  return {
    documentId: document.documentId,
    title: document.title,
    model: embedder.model,
    passages: passages.map((passage, index) => ({ ...passage, vector: toVector(vectors[index]!) })),
    skippedLines,
  };
}

/**
 * Stores a document and its passages, replacing the previous version. Run it in ONE transaction: a search sees
 * either the whole old version or the whole new one, never a mixture. Returns whether it replaced one.
 */
export async function saveDocument(db: Db, orgId: string, document: PreparedDocument, updatedBy: string): Promise<{ replaced: boolean }> {
  // The upsert also locks the document's row, so two admins replacing the same document take turns.
  const [row] = await db.query<{ inserted: boolean }>(
    `INSERT INTO public.policy_documents AS d (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, document_id) DO UPDATE SET title = excluded.title, updated_by = excluded.updated_by, updated_at = now()
     RETURNING (xmax = 0) AS inserted`,
    [orgId, document.documentId, document.title, updatedBy],
  );
  await db.query("DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, document.documentId]);
  await db.query(
    `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     SELECT $1, $2, r.line, r.content, r.embedding::vector, $6
       FROM unnest($3::int[], $4::text[], $5::text[]) AS r(line, content, embedding)`,
    [
      orgId,
      document.documentId,
      document.passages.map((passage) => passage.line),
      document.passages.map((passage) => passage.content),
      document.passages.map((passage) => passage.vector),
      document.model,
    ],
  );
  return { replaced: !row?.inserted };
}

export interface FoundPassage {
  document: string;
  title: string;
  line: number;
  text: string;
  similarity: number;
}

/** The company's passages nearest to the question, closest first, BEFORE the threshold is applied. */
export async function nearestPassages(db: Db, orgId: string, vector: number[], model: string): Promise<FoundPassage[]> {
  await useExactEnoughIndexScans(db);
  const rows = await db.query<{ document: string; title: string; line: number; text: string; similarity: number }>(
    `SELECT n.document_id AS document, d.title, n.line, n.content AS text, 1 - n.distance AS similarity
       FROM (SELECT org_id, document_id, line, content, embedding <=> $2::vector AS distance
               FROM public.policy_passages
              WHERE org_id = $1 AND embedding_model = $3
              ORDER BY embedding <=> $2::vector
              LIMIT $4) AS n
       JOIN public.policy_documents d ON d.org_id = n.org_id AND d.document_id = n.document_id
      ORDER BY n.distance, n.document_id, n.line`,
    [orgId, toVector(vector), model, TOP],
  );
  return rows.map((row) => ({ ...row, similarity: round(row.similarity) }));
}

export interface FoundProduct {
  name: string;
  category: string;
  list_price: string;
  description: string;
  similarity: number;
}

/** The company's products nearest to the question, closest first, BEFORE the threshold is applied. */
export async function nearestProducts(db: Db, orgId: string, vector: number[], model: string): Promise<FoundProduct[]> {
  const rows = await db.query<{ name: string; category: string; list_price: string; description: string; similarity: number }>(
    `SELECT p.name, c.name AS category, p.list_price::text AS list_price, p.description,
            1 - (p.description_embedding <=> $2::vector) AS similarity
       FROM public.products p
       JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1 AND p.embedding_model = $3 AND p.description IS NOT NULL
      ORDER BY p.description_embedding <=> $2::vector, p.name
      LIMIT $4`,
    [orgId, toVector(vector), model, TOP],
  );
  return rows.map((row) => ({ ...row, similarity: round(row.similarity) }));
}

/** Embeds the descriptions of the company's products that have no embedding from this model yet. */
export async function embedProducts(db: Db, orgId: string, embedder: Embedder): Promise<number> {
  const products = await db.query<{ product_id: number; name: string; description: string }>(
    `SELECT product_id, name, description FROM public.products
      WHERE org_id = $1 AND description IS NOT NULL AND embedding_model IS DISTINCT FROM $2
      ORDER BY product_id`,
    [orgId, embedder.model],
  );
  if (products.length === 0) return 0;
  // The name is part of the text: "tea" in "Green Tea 25 bags" is meaning too.
  const vectors = await embedder.embed(products.map((product) => `${product.name}: ${product.description}`));
  await db.query(
    `UPDATE public.products AS p SET description_embedding = r.embedding::vector, embedding_model = $2
       FROM unnest($3::int[], $4::text[]) AS r(product_id, embedding)
      WHERE p.org_id = $1 AND p.product_id = r.product_id`,
    [orgId, embedder.model, products.map((product) => product.product_id), vectors.map(toVector)],
  );
  return products.length;
}

/** Splits found items at the threshold: what is close enough, in order. Empty means "abstain". */
export function closeEnough<T extends { similarity: number }>(found: T[], threshold: number): T[] {
  return found.filter((item) => item.similarity >= threshold);
}

/**
 * For when the HNSW index (migration 0010) is used. An index scan collects its nearest candidates from EVERY
 * company first, and only then drops the rows of other companies, so a small company could get too few
 * results. An iterative scan keeps going until it has enough. It lasts for this transaction only, and
 * changes nothing while Postgres picks the exact search, as it does at today's size.
 */
async function useExactEnoughIndexScans(db: Db): Promise<void> {
  await db.query("SELECT set_config('hnsw.iterative_scan', 'strict_order', true)");
}

/** Three decimals are plenty to compare by, and easier to read. */
function round(similarity: number): number {
  return Math.round(similarity * 1000) / 1000;
}
