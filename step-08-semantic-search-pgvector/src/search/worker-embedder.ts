import { env } from "cloudflare:workers";
import { BGE_M3, type Embedder, checkVectors } from "./embedding";
import { testEmbedder } from "./test-embedder";

/**
 * The Worker's embedder: bge-m3 on Workers AI, through the AI binding. The binding needs no key, and the text
 * goes only to Cloudflare, which already runs this Worker.
 */
const workersAi: Embedder = {
  model: BGE_M3,
  async embed(texts) {
    if (texts.length === 0) return [];
    const output = await env.AI.run(BGE_M3, { text: texts });
    return checkVectors("data" in output ? output.data : undefined, texts.length);
  },
};

/**
 * Picks the embedder by the EMBEDDER variable: "workers-ai" (wrangler.jsonc) or "test" (vitest.config.ts).
 * Anything else stops the request, so a typo can never quietly switch a live server to the test embedder.
 */
export function embedder(): Embedder {
  const choice: string = env.EMBEDDER;
  if (choice === "workers-ai") return workersAi;
  if (choice === "test") return testEmbedder;
  throw new Error(`EMBEDDER must be "workers-ai" or "test".`);
}
