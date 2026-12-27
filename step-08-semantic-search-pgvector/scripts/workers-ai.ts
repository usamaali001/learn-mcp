/**
 * bge-m3 for the scripts on your computer, through Workers AI's REST API. (The Worker uses the AI binding instead,
 * which needs no token.)
 *
 * It reads WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN from .env.ai, which git ignores (see env.ai.example).
 * The names are ours on purpose: Wrangler reads CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID by itself, so a
 * token under that name would also be used for `npm run deploy`, where it lacks the rights.
 */
import { BGE_M3, type Embedder, checkVectors } from "../src/search/embedding.ts";
import { testEmbedder } from "../src/search/test-embedder.ts";

function setting(name: string): string {
  const value = process.env[name];
  if (!value || value.includes("REPLACE_ME")) {
    throw new Error(`${name} is missing. Copy env.ai.example to .env.ai and fill it in, or add --test-embedder for a run without the real model.`);
  }
  return value;
}

export function workersAiOverRest(): Embedder {
  const account = setting("WORKERS_AI_ACCOUNT_ID");
  const token = setting("WORKERS_AI_API_TOKEN");
  if (!/^[0-9a-f]{32}$/.test(account)) throw new Error("WORKERS_AI_ACCOUNT_ID should be the 32-character account ID.");
  return {
    model: BGE_M3,
    async embed(texts) {
      if (texts.length === 0) return [];
      const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${BGE_M3}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: texts }),
      });
      const body = (await response.json().catch(() => ({}))) as { result?: { data?: unknown }; errors?: { code?: number; message?: string }[] };
      if (!response.ok) {
        const reason = body.errors?.map((error) => `${error.code ?? ""} ${error.message ?? ""}`.trim()).join("; ");
        throw new Error(`Workers AI answered ${response.status}${reason ? `: ${reason}` : ""}. Check the token's permissions and the account ID in .env.ai.`);
      }
      return checkVectors(body.result?.data, texts.length);
    },
  };
}

/** The real model, unless the command says --test-embedder. Never falls back quietly from one to the other. */
export function chosenEmbedder(): Embedder {
  return process.argv.includes("--test-embedder") ? testEmbedder : workersAiOverRest();
}
