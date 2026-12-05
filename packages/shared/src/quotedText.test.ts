import { COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { quoteSelectionInComment } from "./quotedText.ts";

describe("quoteSelectionInComment", () => {
  const MAX = COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS;

  it("quotes the selection verbatim, its edge whitespace included, above the comment", () => {
    expect(quoteSelectionInComment("  if (x) {\r\n    y();\n\n  }  ", " Why? ")).toBe(
      "```text\n  if (x) {\n    y();\n\n  }  \n```\n\nWhy?",
    );
    expect(quoteSelectionInComment("  ", "Why?")).toBe("Why?");
  });

  it("keeps Markdown in the selection literal with a fence longer than its backticks", () => {
    expect(quoteSelectionInComment("**important** ```js", "")).toBe(
      "````text\n**important** ```js\n````",
    );
  });

  it("cuts a long selection to a marked excerpt", () => {
    const capped = quoteSelectionInComment("a".repeat(9_000), "Why?");
    expect(capped).toMatch(/^```text\na+\n```\n\(excerpt: the selection was longer\)\n\nWhy\?$/);
    expect(capped.length).toBeLessThanOrEqual(8_000 + "\n\nWhy?".length);

    expect(quoteSelectionInComment("already cut", "Why?", true)).toBe(
      "```text\nalready cut\n```\n(excerpt: the selection was longer)\n\nWhy?",
    );
  });

  it("keeps the quote beside a comment that would fill the record alone", () => {
    const quote = `\`\`\`text\n${"q".repeat(100)}\n\`\`\``;
    const fitted = quoteSelectionInComment("q".repeat(100), "c".repeat(15_955));
    expect(fitted.length).toBe(MAX);
    expect(fitted.startsWith(`${quote}\n\nccc`)).toBe(true);
    expect(fitted.endsWith("c…")).toBe(true);

    const excerpt = quoteSelectionInComment("q".repeat(1_000), "c".repeat(MAX));
    expect(excerpt.length).toBe(MAX);
    expect(excerpt).toMatch(/^```text\nq+\n```\n\(excerpt: the selection was longer\)\n\nc/);
    expect(excerpt).toContain(`\n${"q".repeat(400)}\n`);
  });

  it("keeps the quote's words when its backticks would fill an excerpt's fence", () => {
    const quote = `short paragraph\n${"`".repeat(4_500)}`;
    for (const comment of ["Why?", "c".repeat(MAX)]) {
      const excerpt = quoteSelectionInComment(quote, comment);
      expect(excerpt.length).toBeLessThanOrEqual(MAX);
      expect(excerpt).toMatch(/^(`{3,})text\nshort paragraph\n`+\n\1\n\(excerpt/);
    }
    const blankStart = quoteSelectionInComment(`${" ".repeat(9_000)}words`, "c".repeat(MAX));
    expect(blankStart.length).toBe(MAX);
    expect(blankStart).toMatch(/^```text\nwords\n```/);
    const indented = quoteSelectionInComment(`${" ".repeat(500)}${"w".repeat(8_000)}`, "Why?");
    expect(indented).toMatch(new RegExp(`^\`\`\`text\\n {500}w+\\n\`\`\`\\n\\(excerpt`));
  });
});
