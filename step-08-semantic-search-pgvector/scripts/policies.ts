/** Reads the sample policies in policies/<set>/: one document per .md file. */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PolicyDocument } from "../src/search/store.ts";

const POLICIES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "policies");

export function policySets(): string[] {
  return readdirSync(POLICIES_DIR, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

export function readPolicies(set: string): PolicyDocument[] {
  if (!policySets().includes(set)) throw new Error(`There is no policy set "${set}". Choose one of: ${policySets().join(", ")}.`);
  return readdirSync(join(POLICIES_DIR, set))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => {
      const content = readFileSync(join(POLICIES_DIR, set, name), "utf8");
      const documentId = name.slice(0, -".md".length);
      return { documentId, title: /^#\s+(.+)$/m.exec(content)?.[1]?.trim() ?? documentId, content };
    });
}
