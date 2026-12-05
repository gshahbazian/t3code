import {
  AssistantCitation,
  COMPOSER_CONTEXT_CITATION_COMMENT_MAX_CHARS,
  COMPOSER_CONTEXT_CITATION_TEXT_MAX_CHARS,
  type CitationAnchor,
  type CitationContextRecord,
  type CitationFileAnchor,
  type ComposerContextRecord,
  type OrchestrationMessageContext,
  type ReviewCommentContextRecord,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
  splitsSurrogatePair,
} from "./assistantCitations.ts";
import {
  formatComposerContextReference,
  providerInputLength,
  replaceComposerContextReferences,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "./composerContextReferences.ts";
import { quoteSelectionInComment } from "./quotedText.ts";

const LABEL_MAX_CHARS = 64;
const REVIEW_SECTION_ID_MAX_CHARS = 255;
const REVIEW_FILE_PATH_MAX_CHARS = 2_048;
const decodeAssistantCitation = Schema.decodeUnknownOption(AssistantCitation);

function clamp(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, splitsSurrogatePair(text, max) ? max - 1 : max);
}

export function isCitationContextRecord(
  record: ComposerContextRecord | undefined,
): record is CitationContextRecord {
  return record?.kind === "citation" && "text" in record && !("payload" in record);
}

/** A short, single-line preview of `text`, for the chip and anywhere the quote is named. */
export function citationPreview(text: string): string {
  const preview = text.replace(/\s+/g, " ").trim();
  if (preview.length <= LABEL_MAX_CHARS) return preview;
  return `${clamp(preview, LABEL_MAX_CHARS)}…`;
}

/** The comment the user wrote, else the quote, as the chip names it. */
export function citationDisplayLabel(record: Pick<CitationContextRecord, "text" | "comment">) {
  return citationPreview(record.comment?.trim() || record.text);
}

export function withCitationComment(
  record: CitationContextRecord,
  comment: string,
): CitationContextRecord {
  const { comment: _previous, ...rest } = record;
  const trimmed = clamp(comment.trim(), COMPOSER_CONTEXT_CITATION_COMMENT_MAX_CHARS);
  if (!trimmed) return rest;
  return { ...rest, comment: trimmed };
}

/** `id` names this citation in its draft; Cite mints a fresh one each time. */
export function citationContextRecord(input: {
  readonly id: string;
  readonly text: string;
  readonly comment?: string | undefined;
  readonly truncated?: boolean | undefined;
  readonly anchor?: CitationAnchor | undefined;
}): CitationContextRecord {
  const source = input.text.replace(/\r\n?/g, "\n");
  let text = clamp(source, COMPOSER_CONTEXT_CITATION_TEXT_MAX_CHARS);
  // A cut quote must show words, so it drops leading whitespace only when that crowds them out.
  if (text.length < source.length && !text.trim()) {
    text = clamp(source.trimStart(), COMPOSER_CONTEXT_CITATION_TEXT_MAX_CHARS);
  }
  const record: CitationContextRecord = {
    version: 1,
    kind: "citation",
    contextId: toKindScopedComposerContextId("citation", input.id),
    label: sanitizeComposerContextLabel(citationPreview(text), "citation"),
    text,
    ...(input.truncated || text.length < source.trimStart().length ? { truncated: true } : {}),
    ...(input.anchor === undefined ? {} : { anchor: input.anchor }),
  };
  return withCitationComment(record, input.comment ?? "");
}

export function messageCitationContextRecord(
  id: string,
  citation: AssistantCitation,
): CitationContextRecord {
  const { environmentId, threadId, messageId, start, end, prefix, suffix } = citation;
  return citationContextRecord({
    id,
    text: citation.text,
    comment: citation.comment,
    anchor: { kind: "message", environmentId, threadId, messageId, start, end, prefix, suffix },
  });
}

/** The legacy citation for a record quoting an assistant message, which chat's navigation reads. */
export function assistantCitationFromRecord(
  record: CitationContextRecord,
): AssistantCitation | null {
  const anchor = record.anchor;
  if (anchor?.kind !== "message" || record.truncated) return null;
  const { kind: _kind, ...selector } = anchor;
  return Option.getOrNull(
    decodeAssistantCitation({
      version: 1,
      ...selector,
      text: record.text,
      ...(record.comment === undefined ? {} : { comment: record.comment }),
    }),
  );
}

/** The quote as plain text every server reads: its inline citation link, else the quote itself. */
export function inlineCitationText(record: CitationContextRecord): string {
  const legacy = assistantCitationFromRecord(record);
  if (legacy !== null) return serializeAssistantCitation(legacy);
  return `\n\n${quoteSelectionInComment(record.text, record.comment ?? "", record.truncated)}\n\n`;
}

function fileLinesLabel(lines: CitationFileAnchor["lines"]): string {
  if (lines === undefined) return "file";
  return lines.start === lines.end ? `L${lines.start}` : `L${lines.start} to L${lines.end}`;
}

function reviewCommentFromFileCitation(
  record: CitationContextRecord,
  anchor: CitationFileAnchor,
): ReviewCommentContextRecord {
  const rangeLabel = fileLinesLabel(anchor.lines);
  const name = anchor.path.split(/[\\/]/).at(-1) ?? anchor.path;
  return {
    version: 1,
    kind: "review-comment",
    contextId: toKindScopedComposerContextId("review-comment", record.contextId),
    label: sanitizeComposerContextLabel(`${name} ${rangeLabel}`, "review-comment"),
    sectionId: clamp(`file:${anchor.path}`, REVIEW_SECTION_ID_MAX_CHARS),
    sectionTitle: "File comment",
    filePath: anchor.path,
    startIndex: (anchor.lines?.start ?? 1) - 1,
    endIndex: (anchor.lines?.end ?? 1) - 1,
    rangeLabel,
    text: quoteSelectionInComment(record.text, record.comment ?? "", record.truncated),
    diff: "",
  };
}

/**
 * The same message for a server that predates `citation` records, which would drop them:
 * an assistant quote becomes its inline citation link, a file quote a file comment, and any
 * other quote literal text in the prompt. Drafts keep the records; only the send converts.
 */
export function citationContextForLegacyServer(message: {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
}): { text: string; context?: OrchestrationMessageContext } {
  const records = message.context?.records ?? [];
  const citations = new Map(
    records.filter(isCitationContextRecord).map((record) => [record.contextId, record]),
  );
  if (message.context === undefined || citations.size === 0) {
    return message.context === undefined
      ? { text: message.text }
      : { text: message.text, context: message.context };
  }
  const added = new Map<string, ReviewCommentContextRecord>();
  const text = replaceComposerContextReferences(message.text, (occurrence) => {
    const record = citations.get(occurrence.contextId);
    if (record === undefined) return occurrence.source;
    if (record.anchor?.kind === "file" && record.anchor.path.length <= REVIEW_FILE_PATH_MAX_CHARS) {
      const comment = reviewCommentFromFileCitation(record, record.anchor);
      added.set(comment.contextId, comment);
      return formatComposerContextReference(comment);
    }
    return inlineCitationText(record);
  });
  // A draft can still hold the file comment an earlier legacy send made from the same quote.
  const kept = [
    ...records.filter((record) => !citations.has(record.contextId) && !added.has(record.contextId)),
    ...added.values(),
  ];
  if (kept.length === 0) return { text };
  return { text, context: { ...message.context, records: kept } };
}

/**
 * The input length the server will measure. One predating citations measures only the converted
 * text with its inline quotes expanded, not the percent-encoded links or any records.
 */
export function serverInputLength(
  input: { readonly text: string; readonly records: ReadonlyArray<ComposerContextRecord> },
  serverReadsCitations: boolean,
): number {
  if (serverReadsCitations) return providerInputLength(input);
  const legacy = citationContextForLegacyServer({
    text: input.text,
    context: { version: 1, records: input.records },
  });
  return expandAssistantCitationsForProvider(legacy.text).length;
}
