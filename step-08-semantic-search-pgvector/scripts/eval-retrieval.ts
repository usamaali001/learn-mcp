/**
 * Measures retrieval with the fixed question set in evals/retrieval.json (book lesson 19.16).
 *
 *   npm run eval:retrieval        the real model, bge-m3, through Workers AI (needs .env.ai)
 *   npm run eval:retrieval:test   the deterministic test embedder: no token, no network call to a model
 *
 * Twelve questions, six per company. Two numbers:
 * - FOUND IN THE TOP THREE: of the questions the policies answer, how many returned the right rule (the expected
 *   document and line, at or above the threshold) among their three results.
 * - ABSTAINED WHEN IT SHOULD: of the questions they don't answer, how many returned nothing.
 *
 * It exits with an error if either number is below evals/baseline.json for that model, so a change to the
 * splitting, the model, the threshold or the query that makes retrieval worse fails the build.
 *
 * It also prints both numbers at other thresholds. The threshold has to sit ABOVE the closest rule of every
 * off-topic question and BELOW the right rule of every answerable one; the wider that gap, the safer.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { thresholdFor } from "../src/search/embedding.ts";
import { type FoundPassage, closeEnough, nearestPassages } from "../src/search/store.ts";
import { evalCompany, withEvalDatabase } from "./eval-database.ts";
import { chosenEmbedder } from "./workers-ai.ts";

interface Question {
  id: string;
  company: string;
  question: string;
  expect: { document: string; line: number } | "abstain";
}
interface Score {
  found: number;
  abstained: number;
}

const EVALS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "evals");
const read = <T>(file: string): T => JSON.parse(readFileSync(join(EVALS_DIR, file), "utf8")) as T;

async function main(): Promise<void> {
  const questions = read<Question[]>("retrieval.json");
  const embedder = chosenEmbedder();
  const threshold = thresholdFor(embedder.model, "policies");
  const baseline = read<Record<string, Score>>("baseline.json")[embedder.model];
  if (!baseline) throw new Error(`evals/baseline.json has no numbers for ${embedder.model}.`);

  const vectors = await embedder.embed(questions.map((question) => question.question));
  const results = await withEvalDatabase(embedder, async (db) => {
    const all: { question: Question; nearest: FoundPassage[] }[] = [];
    for (const [index, question] of questions.entries()) {
      const orgId = evalCompany(question.company);
      await db.actAs(orgId);
      all.push({ question, nearest: await nearestPassages(db, orgId, vectors[index]!, embedder.model) });
    }
    return all;
  });

  const isRight = (question: Question, passage: FoundPassage) =>
    question.expect !== "abstain" && passage.document === question.expect.document && passage.line === question.expect.line;
  const passed = ({ question, nearest }: (typeof results)[number], at: number) => {
    const returned = closeEnough(nearest, at);
    return question.expect === "abstain" ? returned.length === 0 : returned.some((passage) => isRight(question, passage));
  };
  const score = (at: number): Score => ({
    found: results.filter((r) => r.question.expect !== "abstain" && passed(r, at)).length,
    abstained: results.filter((r) => r.question.expect === "abstain" && passed(r, at)).length,
  });

  const answerable = results.filter((r) => r.question.expect !== "abstain");
  const offTopic = results.length - answerable.length;
  console.log(`Model ${embedder.model}, threshold ${threshold}\n`);
  for (const result of results) {
    const { question, nearest } = result;
    const expected = question.expect === "abstain" ? "abstain" : `${question.expect.document}:${question.expect.line}`;
    const top = nearest.map((p) => `${p.document}:${p.line} ${p.similarity.toFixed(2)}`).join(", ");
    console.log(`${passed(result, threshold) ? "pass" : "FAIL"}  ${question.id.padEnd(22)} expected ${expected.padEnd(15)} nearest ${top}`);
  }

  const rightOnes = answerable.map((r) => r.nearest.find((p) => isRight(r.question, p))?.similarity ?? 0);
  const wrongOnes = results.filter((r) => r.question.expect === "abstain").map((r) => r.nearest[0]?.similarity ?? 0);
  console.log(`\nLowest similarity of a right rule: ${Math.min(...rightOnes).toFixed(3)}. Highest for an off-topic question: ${Math.max(...wrongOnes).toFixed(3)}.`);
  console.log("\nthreshold  found in top three  abstained when it should");
  for (let at = 30; at <= 70; at += 5) {
    const s = score(at / 100);
    console.log(`${(at / 100).toFixed(2).padEnd(11)}${`${s.found} of ${answerable.length}`.padEnd(20)}${s.abstained} of ${offTopic}`);
  }

  const now = score(threshold);
  console.log(`\nFound in the top three: ${now.found} of ${answerable.length} (baseline ${baseline.found})`);
  console.log(`Abstained when it should: ${now.abstained} of ${offTopic} (baseline ${baseline.abstained})`);
  if (now.found < baseline.found || now.abstained < baseline.abstained) {
    console.error("\nRetrieval got WORSE than the baseline. Fix the change, or explain in NOTES.md why a lower baseline is right.");
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
