import { describe, expect, it } from "vitest";
import { EMBEDDING_DIMENSIONS, checkVectors, thresholdFor } from "../src/search/embedding";
import { splitIntoPassages } from "../src/search/passages";
import { DocumentRejected, MAX_DOCUMENT_CHARS, MAX_RULES, MAX_RULE_CHARS, closeEnough, prepareDocument } from "../src/search/store";
import { testEmbedder } from "../src/search/test-embedder";
import { samplePolicies } from "./helpers";

/** The parts of search by meaning that need no database: splitting, checking vectors, the threshold. */

describe("splitting a document into passages", () => {
  it("makes one passage per numbered rule, with the line it starts on in the file", () => {
    const returns = samplePolicies("company-a").find((d) => d.documentId === "returns")!;
    const { passages, skippedLines } = splitIntoPassages(returns.content);
    expect(passages.map((p) => p.line)).toEqual([4, 5, 6, 7]);
    expect(passages[1]).toEqual({ line: 5, content: "Opened packets and sacks cannot be returned, unless the goods are spoiled." });
    // The citation is the real line of the real file.
    expect(returns.content.split("\n")[5 - 1]).toContain(passages[1]!.content);
    expect(skippedLines).toEqual([1, 2]); // the heading and the owner
  });

  it("joins a rule that runs over several lines, and reads Windows line endings and other list marks", () => {
    const { passages, skippedLines } = splitIntoPassages(
      "1. First rule\r\n   goes on here.\r\n\r\nJust a remark.\r\n2) Second rule.\r\n- Third rule.",
    );
    expect(passages).toEqual([
      { line: 1, content: "First rule goes on here." },
      { line: 5, content: "Second rule." },
      { line: 6, content: "Third rule." },
    ]);
    expect(skippedLines).toEqual([4]);
  });
});

describe("a document that can't be saved as it is", () => {
  const prepare = (content: string) => prepareDocument({ documentId: "x", title: "X", content }, testEmbedder);
  it.each([
    ["no numbered rule", "Please be nice to customers.", /No rules were found/],
    ["too many rules", Array.from({ length: MAX_RULES + 1 }, (_, i) => `${i + 1}. Rule ${i}.`).join("\n"), /51 rules and the limit is 50/],
    ["a rule that is too long", `1. ${"x".repeat(MAX_RULE_CHARS + 1)}`, /line 1 has 1001 characters/],
    ["a document that is too large", `1. ${"x ".repeat(MAX_DOCUMENT_CHARS)}`, /limit is 20000/],
  ])("is refused with the reason: %s", async (_label, content, reason) => {
    const error = await prepare(content).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DocumentRejected);
    expect((error as Error).message).toMatch(reason);
  });
});

describe("checkVectors fails loudly", () => {
  const good = () => new Array<number>(EMBEDDING_DIMENSIONS).fill(0.1);

  it("accepts one 1,024-number vector per text", () => {
    expect(checkVectors([good(), good()], 2)).toHaveLength(2);
  });

  it.each([
    ["no answer at all", undefined, 1],
    ["fewer vectors than texts", [good()], 2],
    ["a vector from a 768-number model", [new Array<number>(768).fill(0.1)], 1],
    ["a number that isn't one", [[...good().slice(1), Number.NaN]], 1],
    ["all zeros", [new Array<number>(EMBEDDING_DIMENSIONS).fill(0)], 1],
  ])("refuses %s", (_label, vectors, expected) => {
    expect(() => checkVectors(vectors, expected)).toThrow();
  });
});

describe("the test embedder and the threshold", () => {
  it("gives the same numbers for the same text, and puts a reworded question near its rule", async () => {
    const [a, again, reworded, other] = await testEmbedder.embed([
      "Opened sacks cannot be returned.",
      "Opened sacks cannot be returned.",
      "Can they send back an open bag?",
      "What is the dress code?",
    ]);
    const cosine = (x: number[], y: number[]) => x.reduce((sum, n, i) => sum + n * y[i]!, 0);
    expect(again).toEqual(a);
    expect(cosine(a!, reworded!)).toBeGreaterThan(thresholdFor(testEmbedder.model, "policies"));
    expect(cosine(a!, other!)).toBeLessThan(thresholdFor(testEmbedder.model, "policies"));
  });

  it("keeps what is at the threshold, drops what is below it, and has no threshold for an unknown model", () => {
    expect(closeEnough([{ similarity: 0.5 }, { similarity: 0.499 }], 0.5)).toEqual([{ similarity: 0.5 }]);
    expect(() => thresholdFor("some-other-model", "policies")).toThrow(/No similarity threshold/);
  });
});
