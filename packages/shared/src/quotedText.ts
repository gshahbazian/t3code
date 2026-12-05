import { COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS } from "@t3tools/contracts";

const QUOTED_SELECTION_MAX_CHARS = 8_000;
// Selected characters a quote keeps beside the longest comment, which is cut for them instead.
const QUOTED_SELECTION_MIN_CHARS = 400;
export const QUOTED_SELECTION_EXCERPT_NOTE = "(excerpt: the selection was longer)";

/** `text` in a fence longer than any backtick run in it, so nothing inside reads as Markdown. */
export const literalFence = (text: string) => {
  const longestRun = Math.max(0, ...Array.from(text.matchAll(/`+/g), (run) => run[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}text\n${text}\n${fence}`;
};

const markedExcerpt = (kept: string) => `${literalFence(kept)}\n${QUOTED_SELECTION_EXCERPT_NOTE}`;

/** The longest marked excerpt of `source`, at least `min` characters, that fits in `room`. */
function longestExcerpt(source: string, min: number, room: number): string {
  // An excerpt's length only grows with what it keeps, so search for the longest prefix.
  let low = min;
  let high = Math.min(source.length, room);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (markedExcerpt(source.slice(0, mid)).length <= room) low = mid;
    else high = mid - 1;
  }
  return markedExcerpt(source.slice(0, low));
}

/** `text` fenced whole, or as a marked excerpt when it is too long beside the comment. */
function fittedQuote(text: string, commentLength: number, truncated: boolean): string {
  if (!truncated && text.length <= QUOTED_SELECTION_MIN_CHARS) return literalFence(text);
  const words = text.trimStart();
  const indent = text.length - words.length;
  const minWords = Math.min(words.length, QUOTED_SELECTION_MIN_CHARS);
  const room = Math.min(
    QUOTED_SELECTION_MAX_CHARS,
    Math.max(
      markedExcerpt(words.slice(0, minWords)).length,
      COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS - commentLength - 2,
    ),
  );
  if (!truncated) {
    const whole = literalFence(text);
    if (whole.length <= room) return whole;
  }
  // An excerpt must show words, so it drops leading whitespace only when that crowds them out.
  if (markedExcerpt(text.slice(0, indent + minWords)).length <= room) {
    return longestExcerpt(text, indent + minWords, room);
  }
  return longestExcerpt(words, minWords, room);
}

/**
 * `comment` after the selected `quote`, verbatim in a code fence. The selection rides in the
 * comment text, which every client and server carries; a quote too long for the record is cut
 * to a marked excerpt, and a comment too long to leave room for one is cut instead.
 */
export function quoteSelectionInComment(quote: string, comment: string, truncated = false): string {
  const body = comment.trim();
  const text = quote.replace(/\r\n?/g, "\n");
  if (!text.trim()) return body.slice(0, COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS);
  const quoted = fittedQuote(text, body.length, truncated);
  if (!body) return quoted;
  const bodyRoom = COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS - quoted.length - 2;
  if (body.length <= bodyRoom) return `${quoted}\n\n${body}`;
  return `${quoted}\n\n${body.slice(0, bodyRoom - 1)}…`;
}
