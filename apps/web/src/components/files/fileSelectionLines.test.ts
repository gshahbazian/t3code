import { describe, expect, it } from "vite-plus/test";

import { buildFileReviewComment } from "~/reviewCommentContext";
import { editorSelectionLines, lineAtOffset, renderedSourceRange } from "./fileSelectionLines";

describe("editorSelectionLines", () => {
  it("covers the lines a selection touches, in either direction", () => {
    const forward = { start: { line: 2, character: 4 }, end: { line: 5, character: 1 } };
    expect(editorSelectionLines(forward)).toEqual({ startLine: 3, endLine: 6 });
    expect(editorSelectionLines({ start: forward.end, end: forward.start })).toEqual({
      startLine: 3,
      endLine: 6,
    });
  });

  it("leaves out a line the selection only reaches the start of", () => {
    expect(
      editorSelectionLines({ start: { line: 0, character: 0 }, end: { line: 3, character: 0 } }),
    ).toEqual({ startLine: 1, endLine: 3 });
  });

  it("has no lines for a collapsed selection", () => {
    expect(
      editorSelectionLines({ start: { line: 1, character: 2 }, end: { line: 1, character: 2 } }),
    ).toBeNull();
  });
});

interface FakeElement {
  tagName: string;
  children: FakeElement[];
  parentElement: FakeElement | null;
  textContent: string;
  classList: { contains(token: string): boolean };
}

const element = (tagName: string, ...content: Array<FakeElement | string>): FakeElement => {
  const children = content.filter((item): item is FakeElement => typeof item !== "string");
  const node: FakeElement = {
    tagName,
    children,
    parentElement: null,
    textContent: content
      .map((item) => (typeof item === "string" ? item : item.textContent))
      .join(""),
    classList: { contains: () => false },
  };
  for (const child of children) child.parentElement = node;
  return node;
};

describe("renderedSourceRange", () => {
  const linesOf = (source: string, root: FakeElement, target: FakeElement) => {
    const found = renderedSourceRange(source, root, target);
    return [lineAtOffset(source, found.start), lineAtOffset(source, found.end - 1)];
  };

  it("finds a paragraph by its place, not by words a link's URL holds", () => {
    const source = "[docs](https://example.test/reset)\n\nreset\n";
    const second = element("P", "reset");
    expect(linesOf(source, element("DIV", element("P", "docs"), second), second)).toEqual([3, 3]);
  });

  it("descends into lists and quotes, and skips definitions Words does not render", () => {
    const source = "# Title\n\n[a]: https://a.test\n\n- one\n- two\n  more\n\n> quoted\n";
    const item = element("LI", "two\nmore");
    const quoted = element("P", "quoted");
    const root = element(
      "DIV",
      element("H1", "Title"),
      element("UL", element("LI", "one"), item),
      element("BLOCKQUOTE", quoted),
    );
    expect(linesOf(source, root, item)).toEqual([6, 7]);
    expect(linesOf(source, root, quoted)).toEqual([9, 9]);
  });

  it("keeps a GitHub alert whole, since it renders a label the source does not have", () => {
    const source = "Intro\n\n> [!NOTE]\n> Careful.\n";
    const content = element("P", "Careful.");
    const root = element(
      "DIV",
      element("P", "Intro"),
      element("DIV", element("P", "Note"), content),
    );
    expect(linesOf(source, root, content)).toEqual([3, 4]);
  });

  it("keeps the whole chunk when it holds raw HTML, which can swallow what follows", () => {
    // Words nests the alert inside the inline `<div>`, so P and DIV line up with the wrong blocks.
    const source = "Before<div>pick me\n\n> [!NOTE]\n> Alert\n";
    const picked = element("P", "pick me");
    const root = element(
      "DIV",
      element("P", "Before"),
      element("DIV", picked, element("DIV", element("P", "Note"), element("P", "Alert"))),
    );
    expect(linesOf(source, root, picked)).toEqual([1, 4]);
  });

  it("keeps the enclosing block when a block's words do not come from its source", () => {
    const source = "alpha\n\nbeta\n";
    const shown = element("P", "beta");
    expect(linesOf(source, element("DIV", shown, element("P", "alpha")), shown)).toEqual([1, 3]);
  });

  it("keeps the whole chunk when it cannot be parsed, or not quickly", () => {
    const deep = `${"- ".repeat(1500)}Deep\n\nSelect me\n`;
    const selected = element("P", "Select me");
    const root = element("DIV", element("UL"), selected);
    expect(() => renderedSourceRange(deep, root, selected)).not.toThrow();
    expect(renderedSourceRange(deep, root, selected)).toEqual({ start: 0, end: deep.length });

    const long = `${"word ".repeat(4000)}\n\nlast\n`;
    const last = element("P", "last");
    expect(renderedSourceRange(long, element("DIV", element("P"), last), last)).toEqual({
      start: 0,
      end: long.length,
    });

    // Short, but its rows and cells would take tens of milliseconds to parse.
    const table = `| a | b |\n| - | - |\n${"| 1 | 2 |\n".repeat(300)}\nafter\n`;
    expect(table.length).toBeLessThan(4096);
    const after = element("P", "after");
    expect(renderedSourceRange(table, element("DIV", element("TABLE"), after), after)).toEqual({
      start: 0,
      end: table.length,
    });
  });

  it("counts a leading byte order mark, which the parser's offsets leave out", () => {
    const source = "\uFEFF# First\n# Second";
    const second = element("H1", "Second");
    expect(linesOf(source, element("DIV", element("H1", "First"), second), second)).toEqual([2, 2]);
  });

  it("cites every footnote definition for any note, since math can shift their numbers", () => {
    // With math on, the reference inside `$…$` renders as math, so note b renders first.
    const source = "Math $[^a]$ then [^b] and [^a].\n\n[^a]: Same?\n[^b]: Same!\n\nAfter\n";
    const shown = element("P", "Same!");
    const root = element(
      "DIV",
      element("P", "Math [^a] then 1 and 2."),
      element("SECTION", element("OL", element("LI", shown, "↩"), element("LI", "Same?↩"))),
      element("P", "After"),
    );
    expect(linesOf(source, root, shown)).toEqual([3, 4]);
  });
});

describe("lineAtOffset", () => {
  it("counts lines as the saved comment does, so a bare CR does not end one", () => {
    const contents = "one\r\ntwo\rstill two\nthree";
    const offset = contents.indexOf("three");
    expect(lineAtOffset(contents, contents.indexOf("still"))).toBe(2);
    expect(lineAtOffset(contents, offset)).toBe(3);
    expect(
      buildFileReviewComment({
        id: "c",
        filePath: "notes.md",
        startLine: lineAtOffset(contents, contents.indexOf("two")),
        endLine: lineAtOffset(contents, offset),
        text: "x",
        contents,
      }).diff,
    ).toBe("two\rstill two\nthree");
  });
});
