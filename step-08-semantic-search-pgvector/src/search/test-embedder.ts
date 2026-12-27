import { EMBEDDING_DIMENSIONS, type Embedder, checkVectors } from "./embedding.ts";

/**
 * A DETERMINISTIC stand-in for the real model, for unit tests and CI: no network, no login, no cost, and the
 * same text always gives the same numbers.
 *
 * It is not a model. It keeps the meaningful words of a text, maps words that mean the same in our sample
 * policies to one concept with the short fixed list below ("PO" and "purchase order", "knock off" and
 * "discount"), gives each concept its own places in the vector, and scales the result to length 1.
 *
 * It CAN prove the wiring: the right company, the right document and line, the threshold, the abstaining.
 * It CAN'T prove that search by meaning is good, because the list was written with these policies in
 * view. Only the real model's run of the question set measures that.
 */

/** Words with the same meaning share one concept. Phrases are replaced before the text is split into words. */
const PHRASES: [RegExp, string][] = [
  [/\bpurchase orders?\b|\bpos?\b/g, " purchaseorder "],
  [/\bknock(ed)? off\b|\bprice cuts?\b|\bmoney off\b|\b(percent|%) off\b/g, " discount "],
  [/\bsen[dt] (it|them|goods)? ?back\b/g, " return "],
  [/\bmoney back\b/g, " refund paid "],
  [/\bfirst[- ]time\b|\bfirst order\b/g, " new "],
  [/\bon account\b/g, " credit "],
  [/\blist price\b/g, " listprice "],
  [/\blate fee\b/g, " late penalty "],
];

const CONCEPTS: Record<string, string[]> = {
  discount: ["discount", "reduction", "rebate"],
  customer: ["customer", "buyer", "client", "shop"],
  regular: ["returning", "regular", "loyal", "repeat"],
  return: ["return", "returned"],
  refund: ["refund", "refunded"],
  damaged: ["damaged", "broken", "cracked"],
  pay: ["pay", "paid", "settle"],
  invoice: ["invoice", "bill"],
  late: ["late", "overdue"],
  penalty: ["penalty", "fee", "fine"],
  ship: ["ship", "shipped", "send", "dispatch"],
  delivery: ["delivery", "arrived", "delivered"],
  opened: ["opened", "open"],
  sack: ["sack", "packet", "bag"],
  approve: ["approved", "approval", "approve"],
};

const STOP_WORDS = new Set(
  ("a an and any are as at be before by can do does for from get gets how i if in is it its long many may more much must my need needs " +
    "no not now of off on only or our should take than that the their them there they this to up us want wants we what when which while " +
    "with within you your never one take does day days working goods box boxes").split(" "),
);

const CONCEPT_OF = new Map(Object.entries(CONCEPTS).flatMap(([concept, words]) => words.map((word) => [word, concept] as const)));

/** A small, stable hash (FNV-1a), so a word always lands in the same places on every machine. */
function hash(text: string): number {
  let value = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    value ^= text.charCodeAt(i);
    value = Math.imul(value, 0x01000193);
  }
  return value >>> 0;
}

function concepts(text: string): string[] {
  let normal = text.toLowerCase().replace(/(\d),(?=\d)/g, "$1");
  for (const [pattern, replacement] of PHRASES) normal = normal.replace(pattern, replacement);
  return (normal.match(/[a-z0-9]+/g) ?? [])
    // Words that carry no topic, and bare numbers ("15 days" is in almost every rule), would only add noise.
    .filter((word) => !STOP_WORDS.has(word) && !/^\d+$/.test(word))
    .map((word) => CONCEPT_OF.get(word) ?? CONCEPT_OF.get(word.replace(/s$/, "")) ?? word.replace(/s$/, ""));
}

function vectorFor(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const found = new Set(concepts(text));
  // A text with no meaningful word still needs a direction of its own, close to nothing else.
  if (found.size === 0) found.add(`(empty) ${text}`);
  for (const concept of found) {
    // Four places per concept: if two concepts share one by chance, the other three still tell them apart.
    for (let n = 0; n < 4; n += 1) {
      const h = hash(`${n}:${concept}`);
      vector[h % EMBEDDING_DIMENSIONS]! += h & 0x10000 ? 1 : -1;
    }
  }
  const length = Math.hypot(...vector) || 1;
  return vector.map((n) => n / length);
}

export const testEmbedder: Embedder = {
  model: "test-lexicon-v1",
  embed: async (texts) => checkVectors(texts.map(vectorFor), texts.length),
};
