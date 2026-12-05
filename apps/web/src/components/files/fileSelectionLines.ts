import {
  LARGE_MARKDOWN_CHUNK_MAX_CHARS,
  type MarkdownBlock,
  type MarkdownSourceMap,
  type MarkdownSourceRange,
  markdownSourceMap,
  type SplitMarkdown,
} from "@t3tools/shared/markdownChunks";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";

interface EditorPosition {
  readonly line: number;
  readonly character: number;
}

const isAtOrBefore = (a: EditorPosition, b: EditorPosition) =>
  a.line < b.line || (a.line === b.line && a.character <= b.character);

/** The 1-based lines an editor selection covers; an end at the start of a line leaves that line out. */
export function editorSelectionLines(selection: {
  readonly start: EditorPosition;
  readonly end: EditorPosition;
}): { startLine: number; endLine: number } | null {
  let { start, end } = selection;
  if (!isAtOrBefore(start, end)) [start, end] = [end, start];
  if (start.line === end.line && start.character === end.character) return null;
  const startLine = start.line + 1;
  if (end.character === 0 && end.line > start.line) return { startLine, endLine: end.line };
  return { startLine, endLine: end.line + 1 };
}

/** The document's selection as a live range, when it lies inside `root`'s shadow tree. */
export function shadowSelectionRange(root: ShadowRoot): Range | null {
  const selection = document.getSelection();
  if (!selection?.rangeCount) return null;
  let bounds: AbstractRange;
  try {
    bounds = selection.getComposedRanges({ shadowRoots: [root] })[0] ?? selection.getRangeAt(0);
  } catch {
    // Engines without composed ranges report the shadow tree's selection directly.
    bounds = selection.getRangeAt(0);
  }
  if (!root.contains(bounds.startContainer) || !root.contains(bounds.endContainer)) return null;
  const range = document.createRange();
  range.setStart(bounds.startContainer, bounds.startOffset);
  range.setEnd(bounds.endContainer, bounds.endOffset);
  return range;
}

/** The 1-based line holding `offset`, counted as `buildFileReviewComment` splits lines: on LF. */
export function lineAtOffset(contents: string, offset: number): number {
  let line = 1;
  for (
    let at = contents.indexOf("\n");
    at !== -1 && at < offset;
    at = contents.indexOf("\n", at + 1)
  ) {
    line++;
  }
  return line;
}

interface RenderedElement {
  readonly tagName: string;
  readonly children: ArrayLike<RenderedElement>;
  readonly parentElement: RenderedElement | null;
  readonly textContent: string | null;
  readonly classList: { contains(token: string): boolean };
}

// Parse time grows with rows and cells (lines and pipes) faster than with characters: at these
// budgets a chunk parses in ~10 ms at worst. Chunks aim for 4 KB, so most get a precise range;
// one past either budget keeps the whole chunk.
const SOURCE_MAP_MAX_CHARS = 8 * 1024;
const SOURCE_MAP_MAX_ROWS_AND_CELLS = 600;
let lastSourceMap: { text: string; map: MarkdownSourceMap | null } | null = null;

const withinParseBudget = (text: string) => {
  if (text.length > SOURCE_MAP_MAX_CHARS) return false;
  let rowsAndCells = 0;
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if ((code === 10 || code === 124) && ++rowsAndCells > SOURCE_MAP_MAX_ROWS_AND_CELLS) {
      return false;
    }
  }
  return true;
};

/** `text`'s blocks, or `null` when parsing it would be slow or it nests too deep to parse. */
function sourceMapOf(text: string): MarkdownSourceMap | null {
  if (lastSourceMap?.text === text) return lastSourceMap.map;
  let map: MarkdownSourceMap | null = null;
  if (withinParseBudget(text)) {
    try {
      map = markdownSourceMap(maskMarkdownFrontmatter(text));
    } catch {
      map = null;
    }
  }
  lastSourceMap = { text, map };
  return map;
}

// Blocks Words renders nothing for in place; footnote definitions render in the notes section.
const UNRENDERED_BLOCKS = new Set(["definition", "footnoteDefinition", "yaml"]);

/** Whether `element` is what Words renders for `block`; any shape not modeled here is not. */
function rendersAs(block: MarkdownBlock, element: RenderedElement): boolean {
  switch (block.type) {
    case "paragraph":
      return element.tagName === "P";
    case "heading":
      return element.tagName === `H${block.depth}`;
    case "thematicBreak":
      return element.tagName === "HR";
    case "list":
      return element.tagName === (block.ordered ? "OL" : "UL");
    case "listItem":
      return element.tagName === "LI";
    case "blockquote":
      return element.tagName === (block.alert ? "DIV" : "BLOCKQUOTE");
    case "code":
      return element.tagName === "PRE" || element.classList.contains("chat-markdown-codeblock");
    case "table":
      return (
        element.tagName === "TABLE" || element.classList.contains("chat-markdown-table-container")
      );
    default:
      return false;
  }
}

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/** Whether every letter and digit `rendered` shows appears, in order, in `source`. */
function rendersFrom(rendered: string | null, source: string): boolean {
  const haystack = source.toLowerCase();
  let at = 0;
  for (const character of (rendered ?? "").toLowerCase()) {
    if (!WORD_CHARACTER.test(character)) continue;
    at = haystack.indexOf(character, at);
    if (at < 0) return false;
    at += character.length;
  }
  return true;
}

/**
 * The source range in `text` of the innermost block holding `element`, pairing the blocks
 * Words rendered under `root` with the parser's blocks level by level. Pairing needs each level
 * to match tag for tag and each block's words to come from its source; anything less keeps the
 * enclosing block, and raw HTML, which can move what follows it, keeps all of `text`.
 */
export function renderedSourceRange(
  text: string,
  root: RenderedElement,
  element: RenderedElement,
): MarkdownSourceRange {
  const whole = { start: 0, end: text.length };
  const chain: RenderedElement[] = [];
  let node: RenderedElement | null = element;
  while (node && node !== root) {
    chain.unshift(node);
    node = node.parentElement;
  }
  if (!node) return whole;
  const map = sourceMapOf(text);
  if (!map || map.hasHtml) return whole;
  // Words' only `<section>` is the footnotes. Notes number by first reference, which math or
  // nesting can shift, so any note cites every definition.
  if (chain[0]?.tagName === "SECTION") return map.footnoteDefinitions ?? whole;
  let found: MarkdownSourceRange = whole;
  let level = map.blocks;
  let parent = root;
  for (const child of chain) {
    const source = level.filter((block) => !UNRENDERED_BLOCKS.has(block.type));
    const rendered = Array.from(parent.children).filter(
      (item) => !(parent === root && item.tagName === "SECTION"),
    );
    if (
      source.length !== rendered.length ||
      source.some((block, index) => !rendersAs(block, rendered[index]!))
    ) {
      break;
    }
    const block = source[rendered.indexOf(child)];
    if (!block || !rendersFrom(child.textContent, text.slice(block.start, block.end))) break;
    found = block;
    if (block.alert || block.children.length === 0) break;
    level = block.children;
    parent = child;
  }
  return { start: found.start, end: found.end };
}

export interface RenderedSelectionEnd {
  readonly node: Text;
  /** The selection's offset in `node`: where it starts, or where it ends (exclusive). */
  readonly offset: number;
}

export interface RenderedSelectionEnds {
  readonly start: RenderedSelectionEnd;
  readonly end: RenderedSelectionEnd;
  /** The selection as made, whitespace at its ends included, clipped to the rendered sources. */
  readonly quote: Range;
}

// Page chrome inside the rendered file that the selection does not show as selected.
const QUOTE_SKIPPED = "button, svg, .sr-only, .select-none";

const firstTextIn = (chunk: Element, range: Range): RenderedSelectionEnd | null => {
  const walker = chunk.ownerDocument.createTreeWalker(chunk, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    if (text.parentElement?.closest(QUOTE_SKIPPED)) continue;
    if (range.comparePoint(text, text.length) < 0) continue;
    if (range.comparePoint(text, 0) > 0) return null;
    const from = text === range.startContainer ? range.startOffset : 0;
    const to = text === range.endContainer ? range.endOffset : text.length;
    const leading = text.data.slice(from, to).search(/\S/);
    if (leading >= 0) return { node: text, offset: from + leading };
  }
  return null;
};

const lastTextIn = (chunk: Element, range: Range): RenderedSelectionEnd | null => {
  const walker = chunk.ownerDocument.createTreeWalker(chunk, NodeFilter.SHOW_TEXT);
  for (let node = walker.lastChild(); node; node = walker.previousNode()) {
    const text = node as Text;
    if (text.parentElement?.closest(QUOTE_SKIPPED)) continue;
    if (range.comparePoint(text, 0) > 0) continue;
    if (range.comparePoint(text, text.length) < 0) return null;
    const from = text === range.startContainer ? range.startOffset : 0;
    const to = text === range.endContainer ? range.endOffset : text.length;
    const selected = text.data.slice(from, to);
    if (/\S/.test(selected)) return { node: text, offset: from + selected.trimEnd().length };
  }
  return null;
};

/** Rendered chunks, and the trailing footnotes section of a chunked file. */
export const RENDERED_MARKDOWN_SOURCES = "[data-markdown-chunk], [data-markdown-footnotes]";

/**
 * The first and last text a selection holds in rendered sources, so an end past them (a
 * triple click's end in the next block, Select All's end outside the list) does not count.
 */
export function renderedSelectionEnds(
  range: Range,
  sources: readonly Element[],
): RenderedSelectionEnds | null {
  const hit = sources.filter((source) => range.intersectsNode(source));
  let start: RenderedSelectionEnd | null = null;
  for (const source of hit) if ((start = firstTextIn(source, range))) break;
  let end: RenderedSelectionEnd | null = null;
  for (const source of hit.toReversed()) if ((end = lastTextIn(source, range))) break;
  if (!start || !end) return null;
  const quote = range.cloneRange();
  const first = hit[0]!;
  const last = hit.at(-1)!;
  if (range.isPointInRange(first, 0)) quote.setStart(first, 0);
  if (range.isPointInRange(last, last.childNodes.length)) {
    quote.setEnd(last, last.childNodes.length);
  }
  return { start, end, quote };
}

const rangeBetween = ({ start, end }: RenderedSelectionEnds): Range => {
  const range = start.node.ownerDocument.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
};

/** The most selected text a quote keeps; a comment holds at most twice this. */
const RENDERED_QUOTE_MAX_CHARS = 8_000;

/** Ends `range` after `max` characters of text; whether it held more. Reads no layout. */
function capRangeText(range: Range, max: number): boolean {
  const { startContainer, startOffset, endContainer, endOffset } = range;
  const walker = startContainer.ownerDocument!.createTreeWalker(
    range.commonAncestorContainer,
    NodeFilter.SHOW_TEXT,
  );
  walker.currentNode = startContainer.childNodes[startOffset] ?? startContainer;
  let total = 0;
  for (
    let node = walker.currentNode instanceof Text ? walker.currentNode : walker.nextNode();
    node;
    node = walker.nextNode()
  ) {
    const text = node as Text;
    if (range.comparePoint(text, text.length) < 0) continue;
    if (range.comparePoint(text, 0) > 0) break;
    const from = text === startContainer ? startOffset : 0;
    const to = text === endContainer ? endOffset : text.length;
    if (total + to - from > max) {
      range.setEnd(text, from + max - total);
      return true;
    }
    total += to - from;
  }
  return false;
}

/**
 * The text a rendered selection shows, as the browser lays it out (a `<br>` or a code block's
 * indentation and blank lines included), cut short when it is longer than a quote keeps.
 */
export function renderedSelectionText(ends: RenderedSelectionEnds): {
  text: string;
  truncated: boolean;
} {
  let range = ends.quote.cloneRange();
  // Cutting first keeps the clone and layout below small however much is selected.
  const truncated = capRangeText(range, RENDERED_QUOTE_MAX_CHARS);
  // A cut that keeps only leading whitespace starts at the first selected words instead.
  if (truncated && range.comparePoint(ends.start.node, ends.start.offset + 1) > 0) {
    range = ends.quote.cloneRange();
    range.setStart(ends.start.node, ends.start.offset);
    capRangeText(range, RENDERED_QUOTE_MAX_CHARS);
  }
  const document = ends.start.node.ownerDocument;
  // `innerText` lays out line breaks as the page shows them, but only for rendered nodes; the
  // ancestors keep a code block's preserved whitespace.
  let content: Node = range.cloneContents();
  const common = range.commonAncestorContainer;
  for (
    let element = common instanceof Element ? common : common.parentElement;
    element;
    element = element.parentElement
  ) {
    const shell = element.cloneNode(false);
    shell.appendChild(content);
    content = shell;
    if (element.matches(RENDERED_MARKDOWN_SOURCES)) break;
  }
  const holder = document.createElement("div");
  holder.style.cssText = "position: fixed; top: 0; left: -100000px; pointer-events: none";
  holder.append(content);
  for (const skipped of holder.querySelectorAll(QUOTE_SKIPPED)) skipped.remove();
  document.body.append(holder);
  try {
    // Line breaks at the ends come from blocks the selection only touches; spaces are its own.
    const laidOut = holder.innerText;
    let text = laidOut.replace(/^\n+|\n+$/g, "");
    // Prose collapses a space at the clone's edge, so restore one the selection holds there.
    // The space can sit in a text node of its own, as beside `**bold**`; one beside a line
    // break is collapsed on the page too.
    const selected = range.toString();
    if (/^\S/.test(laidOut) && /^[^\S\n]+\S/.test(selected)) text = ` ${text}`;
    if (/\S$/.test(laidOut) && /\S[^\S\n]+$/.test(selected)) text = `${text} `;
    return { text, truncated };
  } finally {
    holder.remove();
  }
}

/** From the first span's start to the last one's end; `null` without spans. */
function spansRange(
  spans: readonly (readonly [offset: number, length: number])[],
): MarkdownSourceRange | null {
  if (spans.length === 0) return null;
  return {
    start: Math.min(...spans.map(([start]) => start)),
    end: Math.max(...spans.map(([start, length]) => start + length)),
  };
}

/** The rendered sources `range` touches: the one enclosing it, or each it crosses. */
function selectedSources(range: Range): HTMLElement[] {
  const common = range.commonAncestorContainer;
  const element = common instanceof Element ? common : common.parentElement;
  if (!element) return [];
  const enclosing = element.closest<HTMLElement>(RENDERED_MARKDOWN_SOURCES);
  if (enclosing) return [enclosing];
  return Array.from(element.querySelectorAll<HTMLElement>(RENDERED_MARKDOWN_SOURCES)).filter(
    (host) => range.intersectsNode(host),
  );
}

/**
 * The file lines a rendered Markdown selection covers: those of every block it touches, since
 * rendered order need not be source order (footnotes number by first reference). `null` when
 * its ends are gone.
 */
export function renderedSelectionLines(
  ends: RenderedSelectionEnds,
  markdown: SplitMarkdown,
  contents: string,
): { startLine: number; endLine: number } | null {
  if (!ends.start.node.isConnected || !ends.end.node.isConnected) return null;
  const { chunks, footnotes } = markdown;
  const range = rangeBetween(ends);
  const allDefinitions = spansRange(footnotes?.definitionSpans ?? []);
  const chunkStarts: number[] = [];
  for (let at = 0, index = 0; index < chunks.length; index++) {
    chunkStarts.push(at);
    at += chunks[index]!.text.length + 1;
  }

  /** All of `host`'s file range, checked once; `null` when it no longer matches `contents`. */
  const hostRange = (host: HTMLElement): MarkdownSourceRange | null => {
    // Notes number by first reference, so any of them cites every definition.
    if (host.dataset.markdownFootnotes !== undefined) return allDefinitions;
    const index = Number(host.dataset.markdownChunk);
    const chunk = chunks[index];
    const chunkStart = chunkStarts[index];
    if (!chunk || chunkStart === undefined || !contents.startsWith(chunk.text, chunkStart)) {
      return null;
    }
    return { start: chunkStart, end: chunkStart + chunk.text.length };
  };

  /** The file range of the block holding `text`'s selected part in a chunk at `whole`. */
  const blockRange = (
    host: HTMLElement,
    whole: MarkdownSourceRange,
    text: Text,
  ): MarkdownSourceRange => {
    if (host.dataset.markdownFootnotes !== undefined) return whole;
    // An oversized piece shows its source as one text node.
    if (whole.end - whole.start > LARGE_MARKDOWN_CHUNK_MAX_CHARS) {
      const from = text === range.startContainer ? range.startOffset : 0;
      const to = text === range.endContainer ? range.endOffset : text.length;
      return { start: whole.start + from, end: whole.start + Math.max(from, to) };
    }
    const root = host.firstElementChild;
    const parent = text.parentElement;
    if (!root || !parent) return whole;
    const chunkText = chunks[Number(host.dataset.markdownChunk)]!.text;
    const block = renderedSourceRange(chunkText, root, parent);
    return { start: whole.start + block.start, end: whole.start + block.end };
  };

  const hosts = selectedSources(range);
  let from = Infinity;
  let to = -Infinity;
  for (const host of hosts) {
    const whole = hostRange(host);
    if (!whole) return null;
    const covered = () => from <= whole.start && to >= whole.end;
    if (range.isPointInRange(host, 0) && range.isPointInRange(host, host.childNodes.length)) {
      from = Math.min(from, whole.start);
      to = Math.max(to, whole.end);
      continue;
    }
    const walker = host.ownerDocument.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    let mapped: Element | null = null;
    // Once the union holds the whole chunk (an unparsed chunk maps every text to all of it),
    // its other text adds nothing.
    for (let node = walker.nextNode(); node && !covered(); node = walker.nextNode()) {
      const text = node as Text;
      if (range.comparePoint(text, text.length) < 0) continue;
      if (range.comparePoint(text, 0) > 0) break;
      // Each element maps to one block, so its other text adds nothing.
      if (text.parentElement === mapped || !/\S/.test(text.data)) continue;
      mapped = text.parentElement;
      const found = blockRange(host, whole, text);
      from = Math.min(from, found.start);
      to = Math.max(to, found.end);
    }
  }
  if (from > to) return null;
  return {
    startLine: lineAtOffset(contents, from),
    endLine: lineAtOffset(contents, Math.max(from, to - 1)),
  };
}
