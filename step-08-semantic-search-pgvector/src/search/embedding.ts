/**
 * What an embedding is in this server, shared by the Worker, the scripts, the evals and the tests. Nothing
 * here needs Cloudflare or Node.js, so every side uses exactly the same rules.
 *
 * An EMBEDDING is a list of numbers a model makes from a text, so that texts with similar meaning get
 * lists that point the same way. We compare two of them by COSINE DISTANCE (pgvector's <=>): 0 means the
 * same direction. SIMILARITY is 1 minus that distance, so higher means closer.
 *
 * THE QUESTION AND THE PASSAGES MUST USE THE SAME MODEL. Each model lays meaning out in its own way:
 * number 17 in one model's list has nothing to do with number 17 in another's. Comparing across models
 * still gives a number, and no error, but the number means nothing. So every stored vector carries the name
 * of the model that made it (embedding_model), and a search reads only vectors made by its own model.
 */

/** The length of every vector. It must match the model AND the column type, vector(1024). */
export const EMBEDDING_DIMENSIONS = 1024;

/** The real model: BAAI's bge-m3, run by Cloudflare Workers AI. */
export const BGE_M3 = "@cf/baai/bge-m3";

/** Turns texts into vectors with one named model. The Worker, the scripts and the tests each supply one. */
export interface Embedder {
  readonly model: string;
  embed(texts: string[]): Promise<number[][]>;
}

/**
 * Fails loudly unless there is one vector per text and each has exactly 1,024 real numbers. A short,
 * empty or NaN vector would otherwise be stored or searched, and only show up later as bad answers.
 */
export function checkVectors(vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`The embedding model returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${expected} texts.`);
  }
  for (const [index, vector] of vectors.entries()) {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`Vector ${index + 1} has ${Array.isArray(vector) ? vector.length : "no"} numbers, not ${EMBEDDING_DIMENSIONS}.`);
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) throw new Error(`Vector ${index + 1} holds something that isn't a number.`);
    // Cosine distance from an all-zero vector is undefined (NaN in Postgres).
    if (vector.every((n) => n === 0)) throw new Error(`Vector ${index + 1} is all zeros.`);
  }
  return vectors as number[][];
}

/** pgvector's text form, "[0.1,0.2,...]". Sent as a query parameter and cast with ::vector. */
export function toVector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

/**
 * THE THRESHOLD: the lowest similarity a search accepts. Below it, the search abstains.
 *
 * It belongs to the model, because each model spreads its similarities differently, and to what is searched:
 * policy rules all sound alike (business rules), so an off-topic question scores higher against them than an
 * unrelated request scores against products. The policy values are measured with the question set
 * (npm run eval:retrieval), and bge-m3's product value by hand. NOTES.md has the numbers behind them.
 */
export type SearchKind = "policies" | "products";

const THRESHOLDS: Record<string, Record<SearchKind, number>> = {
  [BGE_M3]: { policies: 0.55, products: 0.5 },
  "test-lexicon-v1": { policies: 0.4, products: 0.4 },
};

export function thresholdFor(model: string, kind: SearchKind): number {
  const threshold = THRESHOLDS[model]?.[kind];
  if (threshold === undefined) throw new Error(`No similarity threshold is set for the embedding model ${model}.`);
  return threshold;
}
