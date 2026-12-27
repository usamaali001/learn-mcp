/**
 * Splits a policy document into PASSAGES: one passage per numbered rule, each with the line it starts on.
 *
 * Why one rule per passage: a rule is what an answer cites, and it carries one meaning. A whole document in
 * one vector blurs all its rules together, so a question about one of them matches weakly. The line is
 * counted from the document's first line (heading and blank lines included), so "returns, line 5" is
 * line 5 when a person opens the file.
 */

export interface Passage {
  line: number;
  content: string;
}

export interface SplitDocument {
  passages: Passage[];
  /** Lines with text that belong to no rule (the heading, the owner line). They are NOT searchable. */
  skippedLines: number[];
}

/** "1. Some rule", "2) Some rule" or "- Some rule". */
const RULE = /^\s*(?:\d{1,3}[.)]|[-*])\s+(.+)$/;

export function splitIntoPassages(document: string): SplitDocument {
  const passages: Passage[] = [];
  const skippedLines: number[] = [];
  let current: Passage | undefined;
  for (const [index, raw] of document.replace(/\r\n?/g, "\n").split("\n").entries()) {
    const line = index + 1;
    const text = raw.trim();
    const rule = RULE.exec(raw);
    if (rule) {
      current = { line, content: rule[1]!.trim() };
      passages.push(current);
    } else if (text === "") {
      current = undefined; // a blank line ends a rule
    } else if (current && !text.startsWith("#")) {
      current.content += ` ${text}`; // a rule that runs over several lines
    } else {
      current = undefined;
      skippedLines.push(line);
    }
  }
  return { passages, skippedLines };
}
