import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  type AssistantCitation,
  type CitationContextRecord,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useState } from "react";
import { T, useGT } from "gt-react-native";
import { Platform, ScrollView, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOpenLinkedThread } from "../features/threads/useOpenLinkedThread";
import { requestThreadMessageJump } from "../features/threads/threadMessageJump";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import { AppText as Text } from "./ui/AppText";
import { ListActionRow } from "./ui/ListActionRow";
import { ListSection } from "./ui/ListSection";
import { Sheet } from "./ui/Sheet";

const CONTEXT_CHARS = 80;

function contextBefore(prefix: string) {
  const flat = prefix.replace(/\s+/g, " ");
  if (flat.length <= CONTEXT_CHARS) return flat.trimStart();
  const cut = flat.slice(-CONTEXT_CHARS);
  return `…${cut.slice(cut.indexOf(" ") + 1)}`;
}

function contextAfter(suffix: string) {
  const flat = suffix.replace(/\s+/g, " ");
  if (flat.length <= CONTEXT_CHARS) return flat.trimEnd();
  const cut = flat.slice(0, CONTEXT_CHARS);
  return `${cut.slice(0, cut.lastIndexOf(" "))}…`;
}

interface QuoteSheetProps {
  readonly onClose: () => void;
  readonly onRemove?: () => void;
  readonly onCommentChange?: (comment: string) => void;
  readonly canChangeComment?: (comment: string) => boolean;
}

export function AssistantCitationSheet(
  props: QuoteSheetProps & { readonly citation: AssistantCitation },
) {
  const { citation, ...rest } = props;
  return <QuoteSheet {...rest} quote={citation} message={citation} />;
}

/** A `citation` record: chat quotes jump to their message, file quotes name their lines. */
export function CitationRecordSheet(
  props: QuoteSheetProps & { readonly record: CitationContextRecord },
) {
  const gt = useGT();
  const { record, ...rest } = props;
  const anchor = record.anchor;
  if (anchor?.kind === "message") {
    return <QuoteSheet {...rest} quote={{ ...anchor, ...record }} message={anchor} />;
  }
  if (anchor?.kind !== "file") return <QuoteSheet {...rest} quote={record} />;
  let fileSource = anchor.path;
  if (anchor.lines && anchor.lines.start === anchor.lines.end) {
    fileSource = gt`${{ path: anchor.path }}, line ${{ line: anchor.lines.start }}`;
  } else if (anchor.lines) {
    fileSource = gt`${{ path: anchor.path }}, lines ${{ start: anchor.lines.start }}–${{ end: anchor.lines.end }}`;
  }
  return <QuoteSheet {...rest} quote={record} fileSource={fileSource} />;
}

function QuoteSheet(
  props: QuoteSheetProps & {
    readonly quote: {
      readonly text: string;
      readonly comment?: string | undefined;
      readonly prefix?: string;
      readonly suffix?: string;
    };
    readonly message?: Pick<AssistantCitation, "environmentId" | "threadId" | "messageId">;
    readonly fileSource?: string;
  },
) {
  const gt = useGT();
  const openLinkedThread = useOpenLinkedThread();
  const insets = useSafeAreaInsets();
  const citation = props.quote;
  const message = props.message;
  const [comment, setComment] = useState(citation.comment ?? "");
  const commentChanged = comment.trim() !== (citation.comment ?? "");
  const commentTooLong = commentChanged && props.canChangeComment?.(comment) === false;
  const close = () => {
    if (commentTooLong) return;
    if (props.onCommentChange && commentChanged) {
      props.onCommentChange(comment);
    }
    props.onClose();
  };
  return (
    <Sheet
      title={gt({ context: "noun, a quoted passage" })`Quote`}
      onClose={close}
      dismissDisabled={commentTooLong}
    >
      <ScrollView
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          gap: 24,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        <View className="flex-row gap-3 rounded-2xl bg-grouped-card p-4">
          <View className="w-1 rounded-full bg-primary" />
          <Text selectable textRole="body" className="min-w-0 flex-1 text-foreground-muted">
            {contextBefore(citation.prefix ?? "")}
            <Text className="font-t3-medium text-foreground">{citation.text}</Text>
            {contextAfter(citation.suffix ?? "")}
          </Text>
        </View>
        {props.fileSource && (
          <Text selectable textRole="body" className="text-foreground-muted">
            {props.fileSource}
          </Text>
        )}
        {props.onCommentChange ? (
          <ListSection title={gt({ context: "noun" })`Comment`}>
            <TextInput
              accessibilityLabel={gt`Comment on quote`}
              placeholder={gt`Add an optional comment…`}
              placeholderTextColorClassName="accent-foreground-muted"
              multiline
              maxLength={ASSISTANT_CITATION_MAX_COMMENT_LENGTH}
              value={comment}
              onChangeText={setComment}
              className="min-h-24 px-4 py-3 text-base text-foreground"
              style={{ textAlignVertical: "top" }}
            />
            {commentTooLong ? (
              <Text textRole="body" className="px-4 pb-3 text-foreground-muted">
                <T>
                  This comment makes the message too long to send. Shorten it to save and close.
                </T>
              </Text>
            ) : null}
          </ListSection>
        ) : citation.comment ? (
          <ListSection title={gt({ context: "noun" })`Comment`}>
            <Text selectable textRole="body" className="px-4 py-3 text-foreground">
              {citation.comment}
            </Text>
          </ListSection>
        ) : null}
        <ListSection>
          {message && (
            <ListActionRow
              icon="arrow.up.right"
              label={gt`Go to message`}
              onPress={() => {
                if (commentTooLong) return;
                close();
                requestThreadMessageJump(scopedThreadKey(message), message.messageId);
                openLinkedThread(message);
              }}
            />
          )}
          <ListActionRow
            icon="doc.on.doc"
            label={gt`Copy quote`}
            onPress={() => copyTextWithHaptic(citation.text)}
          />
          {props.onRemove ? (
            <ListActionRow
              icon="trash"
              label={gt`Remove from draft`}
              tone="danger"
              onPress={props.onRemove}
            />
          ) : null}
        </ListSection>
      </ScrollView>
    </Sheet>
  );
}
