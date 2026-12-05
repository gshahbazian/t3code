import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  AssistantCitation,
  CitationContextRecord,
  EnvironmentId,
  ResponseContextRecord,
} from "@t3tools/contracts";
import {
  assistantCitationLabel,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import {
  assistantCitationFromRecord,
  citationDisplayLabel,
  citationPreview,
} from "@t3tools/shared/citationContext";
import { Link, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { FileTextIcon, PencilIcon, QuoteIcon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import {
  findAssistantCitationSourceAnchor,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import {
  assistantCitationNavigation,
  assistantCitationRoute,
} from "../../lib/assistantCitationNavigation";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { ContextChip, ContextChipAction, ContextChipLabel } from "../ContextChip";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  AssistantCitationCommentEditor,
  type AssistantCitationCommentDictation,
} from "./AssistantCitationCommentEditor";
import { resolveAssistantCitationCommentDismissal } from "./assistantCitationCommentDismissal";
import { observeAssistantCitationCommentSource } from "./AssistantCitationSource";
import { composerFloatingLayerProps } from "./composerEventScope";
import { textDirection } from "~/textDirection";

function useCitationSourceLinkProps(citation: AssistantCitation, copyMarkdown?: string) {
  const navigate = useNavigate();
  const sourceThread = useQuietThreadShell(
    scopeThreadRef(citation.environmentId, citation.threadId),
  );
  return {
    ...assistantCitationRoute(citation, sourceThread),
    "data-markdown-copy": copyMarkdown ?? serializeAssistantCitation(citation),
    onClick: (event: ReactMouseEvent<HTMLAnchorElement>) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      event.preventDefault();
      void navigate(assistantCitationNavigation(citation, sourceThread));
    },
  };
}

const flat = (text: string) => text.replace(/\s+/g, " ");

/**
 * The card a response shows as inside a message. Clicking it goes to the source; a comment follows
 * as text. `leading` and `trailing` say it starts or ends its block, which already has spacing.
 */
function ResponseCard({
  citation,
  sourceCopyMarkdown,
  copyMarkdown,
  cardCopyMarkdown = copyMarkdown,
  label,
  title,
  preview,
  comment,
  leading,
  trailing,
}: {
  citation: AssistantCitation;
  sourceCopyMarkdown?: string | undefined;
  copyMarkdown: string;
  cardCopyMarkdown?: string;
  label: string;
  title?: string | undefined;
  preview: ReactNode;
  comment?: string | undefined;
  leading: boolean;
  trailing: boolean;
}) {
  const linkProps = useCitationSourceLinkProps(citation, sourceCopyMarkdown);
  return (
    // One copy boundary for the card and its comment, so a copied card carries the comment once.
    <span
      data-markdown-copy={copyMarkdown}
      className={cn("block", !leading && "mt-[0.65rem]", !trailing && "mb-[0.65rem]")}
    >
      <Link
        {...linkProps}
        // A selection inside the card's boundary copies the card here and the comment as text.
        data-markdown-copy={cardCopyMarkdown}
        // The response is findable in its own message; here it is clamped and mostly hidden.
        data-thread-find-ignore
        aria-label={label}
        // The message's markdown styles colour and underline links; a card is neither.
        className="block min-w-0 rounded-lg bg-black/10 px-2.5 py-1.5 text-start text-sm text-muted-foreground! no-underline! wrap-break-word hover:bg-black/14 focus-visible:outline-2 focus-visible:outline-ring dark:bg-black/35 dark:hover:bg-black/50"
      >
        {title ? (
          <span className="block truncate text-xs font-medium text-foreground/80" dir="auto">
            {title}
          </span>
        ) : null}
        <span className="line-clamp-2" dir={textDirection(citation.text)}>
          {preview}
        </span>
      </Link>
      {comment ? (
        <span className="mt-1.5 block whitespace-pre-wrap" dir={textDirection(comment)}>
          {comment}
        </span>
      ) : null}
    </span>
  );
}

/** A passage quoted from a response, with its surrounding context and the user's comment. */
export function AssistantCitationEmbed({
  citation,
  leading,
  trailing,
}: {
  citation: AssistantCitation;
  leading: boolean;
  trailing: boolean;
}) {
  const gt = useGT();
  const { comment, ...quoted } = citation;
  return (
    <ResponseCard
      citation={citation}
      copyMarkdown={serializeAssistantCitation(citation)}
      cardCopyMarkdown={serializeAssistantCitation(quoted)}
      label={gt`Go to quoted response: ${{ label: assistantCitationLabel(quoted) }}`}
      comment={comment}
      leading={leading}
      trailing={trailing}
      preview={<QuotedPreview citation={citation} />}
    />
  );
}

function QuotedPreview({ citation }: { citation: AssistantCitation }) {
  if (citation.prefix === "" && citation.suffix === "") return flat(citation.text);
  return (
    <>
      {citation.prefix && `…${flat(citation.prefix)}`}
      <mark className="rounded-sm bg-foreground/12 px-0.5 text-foreground">
        {flat(citation.text)}
      </mark>
      {citation.suffix && `${flat(citation.suffix)}…`}
    </>
  );
}

/** A quote a sent message carries, as a card that leads back to its source when it can. */
export function CitationRecordCard({
  record,
  copyMarkdown,
  leading,
  trailing,
  onOpenFile,
}: {
  record: CitationContextRecord;
  copyMarkdown: string;
  leading: boolean;
  trailing: boolean;
  onOpenFile: (() => void) | null;
}) {
  const gt = useGT();
  const citation = assistantCitationFromRecord(record);
  if (citation) {
    return (
      <ResponseCard
        citation={citation}
        sourceCopyMarkdown={copyMarkdown}
        copyMarkdown={copyMarkdown}
        label={gt`Go to quoted response: ${{ label: citationPreview(record.text) }}`}
        comment={record.comment}
        leading={leading}
        trailing={trailing}
        preview={<QuotedPreview citation={citation} />}
      />
    );
  }
  const anchor = record.anchor?.kind === "file" ? record.anchor : null;
  const cardClassName =
    "block w-full min-w-0 rounded-lg bg-black/10 px-2.5 py-1.5 text-start text-sm text-muted-foreground wrap-break-word dark:bg-black/35";
  const body = (
    <>
      {anchor && (
        <span className="block truncate text-xs font-medium text-foreground/80" dir="auto">
          {citationFileSourceLabel(anchor)}
        </span>
      )}
      <span className="line-clamp-2" dir={textDirection(record.text)}>
        {flat(record.text)}
      </span>
    </>
  );
  return (
    <span
      data-markdown-copy={copyMarkdown}
      className={cn("block", !leading && "mt-[0.65rem]", !trailing && "mb-[0.65rem]")}
    >
      {onOpenFile ? (
        <button
          type="button"
          data-thread-find-ignore
          aria-label={gt`Open quoted file: ${{ label: citationPreview(record.text) }}`}
          className={cn(
            cardClassName,
            "cursor-pointer hover:bg-black/14 focus-visible:outline-2 focus-visible:outline-ring dark:hover:bg-black/50",
          )}
          onClick={onOpenFile}
        >
          {body}
        </button>
      ) : (
        <span data-thread-find-ignore className={cardClassName}>
          {body}
        </span>
      )}
      {record.comment && (
        <span className="mt-1.5 block whitespace-pre-wrap" dir={textDirection(record.comment)}>
          {record.comment}
        </span>
      )}
    </span>
  );
}

function citationFileSourceLabel(
  anchor: Extract<CitationContextRecord["anchor"], { kind: "file" }>,
) {
  const lines = anchor.lines;
  if (!lines) return anchor.path;
  if (lines.start === lines.end) return `${anchor.path}:${lines.start}`;
  return `${anchor.path}:${lines.start}-${lines.end}`;
}

/** The response a message replies to: its subagents, when it had any, and how it starts. */
export function ResponseReplyCard({
  record,
  copyMarkdown,
  leading,
  trailing,
}: {
  record: ResponseContextRecord;
  copyMarkdown: string;
  leading: boolean;
  trailing: boolean;
}) {
  const gt = useGT();
  return (
    <ResponseCard
      citation={record.citation}
      copyMarkdown={copyMarkdown}
      label={gt`Go to the response this replies to: ${{ label: record.label }}`}
      title={record.subagents?.map((subagent) => subagent.title).join(", ")}
      preview={flat(record.citation.text)}
      leading={leading}
      trailing={trailing}
    />
  );
}

export type CitationCommentEditorProps = {
  open: boolean;
  sourceAnchor?: AssistantCitationSourceAnchor | undefined;
  onOpenChange: (open: boolean) => void;
  onCancel?: () => void;
  onSave: (comment: string) => boolean;
  onSaveAndSend?: (comment: string) => boolean;
  onDraftChange?: (comment: string) => void;
  onRestoreFocus?: () => void;
};

const SOURCE_CLASS_NAME =
  "inline-flex min-w-0 items-center gap-[0.2em] self-baseline text-inherit no-underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-current rounded-sm";

/** The citation chip in the composer, with its comment editor. */
export function AssistantCitationChip({
  citation,
  commentEditor,
}: {
  citation: AssistantCitation;
  commentEditor?: CitationCommentEditorProps;
}) {
  const gt = useGT();
  const sourceLinkProps = useCitationSourceLinkProps(citation);
  const label = assistantCitationLabel(citation);
  const copyMarkdown = serializeAssistantCitation(citation);
  return (
    <CitationChipView
      source={
        <Link
          {...sourceLinkProps}
          className={SOURCE_CLASS_NAME}
          aria-label={gt`View cited assistant text: ${{ label }}`}
        >
          <QuoteIcon aria-hidden="true" />
          <ContextChipLabel className="max-w-[16em]" dir={textDirection(label)}>
            {label}
          </ContextChipLabel>
        </Link>
      }
      comment={citation.comment}
      copyMarkdown={copyMarkdown}
      editorKey={copyMarkdown}
      speechOwner={{
        environmentId: citation.environmentId,
        key: JSON.stringify([citation.threadId, citation.messageId, citation.start, citation.end]),
      }}
      observedCitation={citation}
      commentEditor={commentEditor}
    />
  );
}

/** The chip of a `citation` record in the composer, with its comment editor. */
export function CitationRecordChip({
  record,
  copyMarkdown,
  environmentId,
  onOpenFile,
  commentEditor,
}: {
  record: CitationContextRecord;
  copyMarkdown: string;
  environmentId: EnvironmentId | null;
  onOpenFile: (() => void) | null;
  commentEditor?: CitationCommentEditorProps | undefined;
}) {
  const citation = assistantCitationFromRecord(record);
  const speechEnvironmentId = record.anchor?.environmentId ?? environmentId;
  const shared = {
    comment: record.comment,
    copyMarkdown,
    editorKey: `${record.contextId}:${record.comment ?? ""}`,
    observedCitation: citation,
    commentEditor,
    speechOwner: { environmentId: speechEnvironmentId, key: record.contextId },
  };
  if (citation) {
    return (
      <CitationChipView
        {...shared}
        source={
          <MessageCitationSource
            citation={citation}
            copyMarkdown={copyMarkdown}
            label={citationDisplayLabel(record)}
          />
        }
      />
    );
  }
  return (
    <CitationChipView
      {...shared}
      source={<FileCitationSource record={record} onOpenFile={onOpenFile} />}
    />
  );
}

function MessageCitationSource({
  citation,
  copyMarkdown,
  label,
}: {
  citation: AssistantCitation;
  copyMarkdown: string;
  label: string;
}) {
  const gt = useGT();
  const sourceLinkProps = useCitationSourceLinkProps(citation, copyMarkdown);
  return (
    <Link
      {...sourceLinkProps}
      className={SOURCE_CLASS_NAME}
      aria-label={gt`View cited assistant text: ${{ label }}`}
    >
      <QuoteIcon aria-hidden="true" />
      <ContextChipLabel className="max-w-[16em]" dir={textDirection(label)}>
        {label}
      </ContextChipLabel>
    </Link>
  );
}

function FileCitationSource({
  record,
  onOpenFile,
}: {
  record: CitationContextRecord;
  onOpenFile: (() => void) | null;
}) {
  const gt = useGT();
  const label = citationDisplayLabel(record);
  const Icon = record.anchor?.kind === "file" ? FileTextIcon : QuoteIcon;
  const content = (
    <>
      <Icon aria-hidden="true" />
      <ContextChipLabel className="max-w-[16em]" dir={textDirection(label)}>
        {label}
      </ContextChipLabel>
    </>
  );
  if (!onOpenFile) {
    return <span className={SOURCE_CLASS_NAME}>{content}</span>;
  }
  return (
    <button
      type="button"
      className={cn(SOURCE_CLASS_NAME, "cursor-pointer")}
      aria-label={gt`Open quoted file: ${{ label }}`}
      onClick={onOpenFile}
    >
      {content}
    </button>
  );
}

function CitationChipView({
  source,
  comment,
  copyMarkdown,
  editorKey,
  speechOwner,
  observedCitation,
  commentEditor,
}: {
  source: ReactNode;
  comment: string | undefined;
  copyMarkdown: string;
  editorKey: string;
  speechOwner: { environmentId: EnvironmentId | null; key: string };
  /** The assistant text this quotes, watched while its comment is edited beside it. */
  observedCitation: AssistantCitation | null;
  commentEditor?: CitationCommentEditorProps | undefined;
}) {
  const gt = useGT();
  const speechEnvironmentId = speechOwner.environmentId;
  const commentInputRef = useRef<HTMLTextAreaElement>(null);
  const commentPopupRef = useRef<HTMLDivElement>(null);
  const draftCommentRef = useRef<string | null>(null);
  const dictationRef = useRef<AssistantCitationCommentDictation>(null);
  const [voiceSetupOpen, setVoiceSetupOpen] = useState(false);
  const [unavailableSourceAnchor, setUnavailableSourceAnchor] =
    useState<AssistantCitationSourceAnchor | null>(null);
  const commentOpen = commentEditor?.open ?? false;
  const sourceAnchor = commentEditor?.sourceAnchor;
  const activeSourceAnchor = sourceAnchor === unavailableSourceAnchor ? undefined : sourceAnchor;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the uncommitted comment draft held in a ref once the parent closes the comment editor
  useEffect(() => {
    if (!commentOpen) draftCommentRef.current = null;
  }, [commentOpen]);
  const settleDraft = (reason: string): boolean => {
    const dismissal = resolveAssistantCitationCommentDismissal({
      reason,
      draft: draftCommentRef.current,
      savedComment: comment,
    });
    if (dismissal.kind === "commit") return commentEditor?.onSave(dismissal.comment) ?? true;
    return dismissal.kind !== "keep-open";
  };
  // Closing unmounts the editor, which would discard its dictation, so it stays open until that lands.
  const settleDraftOnClose = (reason: string): boolean => {
    const finishing =
      reason !== "escape-key" &&
      dictationRef.current?.finish((comment) => {
        draftCommentRef.current = comment;
        if (settleDraft(reason)) commentEditor?.onOpenChange(false);
      });
    return !finishing && settleDraft(reason);
  };
  // The timeline virtualizes rows, so a vanished source is routine; the user may still be typing.
  const onSourceUnavailable = useEffectEvent(() => {
    if (sourceAnchor) setUnavailableSourceAnchor(sourceAnchor);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the cited DOM source while the comment editor is open and reacts when it disappears
  useEffect(() => {
    if (!commentOpen || !observedCitation || sourceAnchor === unavailableSourceAnchor) return;
    const anchor = sourceAnchor ?? findAssistantCitationSourceAnchor(document, observedCitation);
    if (!anchor) return;
    return observeAssistantCitationCommentSource({
      anchor,
      citation: observedCitation,
      onUnavailable: onSourceUnavailable,
    });
  }, [observedCitation, commentOpen, sourceAnchor, unavailableSourceAnchor]);
  const popupAnchor = activeSourceAnchor
    ? {
        contextElement: activeSourceAnchor.source,
        getBoundingClientRect: () => {
          const rects = activeSourceAnchor.range.getClientRects();
          const rect =
            rects.item(rects.length - 1) ?? activeSourceAnchor.range.getBoundingClientRect();
          // Code blocks and tables scroll sideways inside the message, so the cited
          // text can end in their hidden overflow. Base UI only shifts the popup while
          // it still touches the anchor, so clamp the anchor to the message's width.
          const bounds = activeSourceAnchor.source.getBoundingClientRect();
          const left = Math.min(Math.max(rect.left, bounds.left), bounds.right);
          const right = Math.max(Math.min(rect.right, bounds.right), left);
          return new DOMRect(left, rect.top, right - left, rect.height);
        },
      }
    : undefined;
  return (
    <ContextChip
      kind="citation"
      contentEditable={false}
      data-assistant-citation-chip="true"
      data-markdown-copy={copyMarkdown}
    >
      {source}
      {commentEditor && speechEnvironmentId && (
        <Popover
          open={commentEditor.open && !voiceSetupOpen}
          onOpenChange={(open, eventDetails) => {
            if (!open && !settleDraftOnClose(eventDetails.reason)) {
              eventDetails.cancel();
              return;
            }
            commentEditor.onOpenChange(open);
          }}
        >
          <PopoverTrigger
            aria-label={comment ? gt`Edit citation comment` : gt`Add comment to citation`}
            data-citation-comment-trigger="true"
            render={<ContextChipAction />}
          >
            <PencilIcon aria-hidden="true" />
          </PopoverTrigger>
          {commentEditor.open && (
            <PopoverPopup
              // The editor stays mounted while its voice setup dialog replaces the popover.
              keepMounted
              {...composerFloatingLayerProps}
              side={activeSourceAnchor ? "bottom" : "top"}
              align="end"
              anchor={popupAnchor}
              initialFocus={() => {
                const input = commentInputRef.current;
                if (input) {
                  input.focus({ preventScroll: true });
                  input.setSelectionRange(input.value.length, input.value.length);
                  // Moving the caret doesn't scroll a long comment to it.
                  input.scrollTop = input.scrollHeight;
                }
                return false;
              }}
              finalFocus={
                commentEditor.onRestoreFocus
                  ? () => {
                      const activeElement = document.activeElement;
                      if (
                        activeElement === document.body ||
                        (activeElement !== null && commentPopupRef.current?.contains(activeElement))
                      ) {
                        commentEditor.onRestoreFocus?.();
                      }
                      return false;
                    }
                  : undefined
              }
              ref={commentPopupRef}
              aria-label={gt`Edit citation comment`}
              width="md"
              padding="compact"
              onPointerDown={(event) => event.stopPropagation()}
            >
              <AssistantCitationCommentEditor
                key={editorKey}
                initialComment={comment}
                speechOwner={{ environmentId: speechEnvironmentId, key: speechOwner.key }}
                inputRef={commentInputRef}
                dictationRef={dictationRef}
                onVoiceSetupOpenChange={setVoiceSetupOpen}
                onDraftChange={(comment) => {
                  draftCommentRef.current = comment;
                  commentEditor.onDraftChange?.(comment);
                }}
                onSubmit={(comment) => {
                  if (!commentEditor.onSave(comment)) return false;
                  commentEditor.onOpenChange(false);
                  return true;
                }}
                {...(commentEditor.onSaveAndSend
                  ? {
                      onSubmitAndSend: (comment: string) => {
                        if (!commentEditor.onSaveAndSend?.(comment)) return false;
                        commentEditor.onOpenChange(false);
                        return true;
                      },
                    }
                  : {})}
                onCancel={() => {
                  if (commentEditor.onCancel) {
                    commentEditor.onCancel();
                  } else {
                    commentEditor.onOpenChange(false);
                  }
                }}
              />
            </PopoverPopup>
          )}
        </Popover>
      )}
    </ContextChip>
  );
}
