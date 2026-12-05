import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import {
  type ComposerContextClipboardFragment,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  citationContextRecord,
  messageCitationContextRecord,
} from "@t3tools/shared/citationContext";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { importPastedComposerText, readPastedComposerClipboard } from "./composerInlineTokenPaste";

const thread = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};
const clipboard = (data: Record<string, string>) =>
  readPastedComposerClipboard({ getData: (type) => data[type] ?? "" });
const chip = (title: string) =>
  `[${title}](t3-context://v1/thread/${threadContextRecord(thread, title).contextId})`;

/** Imports every record it is offered, as the composer does for a thread its agent can read. */
const importAll =
  (imported: Array<ComposerContextClipboardFragment>) =>
  (fragment: ComposerContextClipboardFragment) => {
    imported.push(fragment);
    return new Map(fragment.records.map((record) => [record.contextId, record.contextId]));
  };

describe("importPastedComposerText", () => {
  it("pastes a copied thread link back as the chip it was copied from", () => {
    const target = threadChipCopyTarget(thread, "Fix the login flow");
    const imported: Array<ComposerContextClipboardFragment> = [];
    const text = importPastedComposerText(
      clipboard({
        "text/plain": `See ${target.value}`,
        [COMPOSER_CONTEXT_CLIPBOARD_MIME]: encodeComposerContextFragment(target.fragment!)!,
      }),
      importAll(imported),
    );
    expect(text).toBe(`See ${chip("Fix the login flow")}`);
    expect(imported.map((fragment) => fragment.records)).toEqual([target.fragment!.records]);
  });

  it("makes a chip of a v2 link pasted without T3's clipboard format", () => {
    const text = importPastedComposerText(
      clipboard({ "text/plain": "[Login](t3-thread://v2/env-1/thread-1)" }),
      importAll([]),
    );
    expect(text).toBe(chip("Login"));
    const withBrackets = clipboard({
      "text/plain": String.raw`[Fix \[login\]](https://app.t3.codes/threads/env-1/thread-1)`,
    });
    expect(importPastedComposerText(withBrackets, importAll([]))).toBe(chip("Fix login"));
  });

  it("keeps the link when the composer cannot take the thread", () => {
    const pasted = "https://app.t3.codes/threads/env-1/thread-1";
    expect(importPastedComposerText(clipboard({ "text/plain": pasted }), () => new Map())).toBe(
      pasted,
    );
  });

  it("drops a leading BOM so a fenced link example stays literal and the link after it a chip", () => {
    const fenced = "~~~\n<t3-thread://v2/env-1/thread-1>\n~~~";
    const text = importPastedComposerText(
      clipboard({ "text/plain": `\uFEFF${fenced}\n<t3-thread://v2/env-1/thread-1>` }),
      importAll([]),
    );
    expect(text).toBe(`${fenced}\n${chip("Thread")}`);
  });

  it("writes a quote inline where the composer cannot take its record", () => {
    const citation = {
      version: 1 as const,
      ...thread,
      messageId: MessageId.make("message-1"),
      text: "the cache is per environment",
      comment: "why?",
      start: 0,
      end: 28,
      prefix: "",
      suffix: "",
    };
    const quoted = messageCitationContextRecord("cite-1", citation);
    const bare = citationContextRecord({ id: "cite-2", text: "plain quote" });
    const fragment: ComposerContextClipboardFragment = {
      version: 1,
      source: { environmentId: thread.environmentId },
      records: [quoted, bare],
    };
    const text = importPastedComposerText(
      clipboard({
        "text/plain": `A ${formatComposerContextReference(quoted)} B ${formatComposerContextReference(bare)}`,
        [COMPOSER_CONTEXT_CLIPBOARD_MIME]: encodeComposerContextFragment(fragment)!,
      }),
      () => new Map(),
    );
    expect(text).toBe(
      `A ${serializeAssistantCitation(citation)} B \n\n\`\`\`text\nplain quote\n\`\`\`\n\n`,
    );
  });

  it("imports CRLF and CR clipboard text with LF line breaks", () => {
    expect(
      importPastedComposerText(clipboard({ "text/plain": "x\r\n\r\ny\rz" }), () => new Map()),
    ).toBe("x\n\ny\nz");
  });
});
