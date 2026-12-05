import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { use } from "react";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { isSelectionRectVisible } from "~/lib/selectionActions";
import { SelectionCiteButton, type CiteSelection } from "../SelectionCiteButton";
import { BackgroundThreadContext } from "./backgroundThread";

type SelectionClip = Pick<DOMRect, "left" | "right" | "top" | "bottom">;

/** Whether any selected text shows through the viewport and every scroller between. */
function hasVisibleSelectedText(range: Range, viewport: HTMLElement, viewportRect: DOMRect) {
  // A selection can cross blocks with different clipping ancestors.
  const common = range.commonAncestorContainer;
  const walker = document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
  let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
  for (; node; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    if (node.parentElement && getComputedStyle(node.parentElement).userSelect === "none") continue;
    const fragment = document.createRange();
    fragment.selectNodeContents(node);
    if (node === range.startContainer) fragment.setStart(node, range.startOffset);
    if (node === range.endContainer) fragment.setEnd(node, range.endOffset);
    if (!fragment.toString().trim()) continue;
    const lines = Array.from(fragment.getClientRects());
    if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
    const clips: SelectionClip[] = [viewportRect];
    for (
      let element = node.parentElement;
      element && element !== viewport;
      element = element.parentElement
    ) {
      const style = getComputedStyle(element);
      const clipX = style.overflowX !== "visible";
      const clipY = style.overflowY !== "visible";
      if (!clipX && !clipY) continue;
      const bounds = element.getBoundingClientRect();
      const left = bounds.left + element.clientLeft;
      const top = bounds.top + element.clientTop;
      clips.push({
        left: clipX ? left : -Infinity,
        right: clipX ? left + element.clientWidth : Infinity,
        top: clipY ? top : -Infinity,
        bottom: clipY ? top + element.clientHeight : Infinity,
      });
    }
    if (lines.some((line) => isSelectionRectVisible(line, clips))) return true;
  }
  return false;
}

export function AssistantSelectionToolbar({
  viewport,
  threadRef,
  onCite,
}: {
  viewport: HTMLElement | null;
  threadRef: ScopedThreadRef;
  onCite: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
}) {
  const backgroundThread = use(BackgroundThreadContext);

  const resolve = (): CiteSelection<{
    citation: AssistantCitation;
    sourceAnchor: AssistantCitationSourceAnchor;
  }> | null => {
    if (!viewport) return null;
    const captured = captureAssistantTextSelection(viewport, window.getSelection());
    const messageId = captured?.source.dataset.assistantCitationSource;
    if (!captured || !messageId) return null;
    const viewportRect = viewport.getBoundingClientRect();
    if (!isSelectionRectVisible(captured.range.getBoundingClientRect(), [viewportRect])) {
      return null;
    }
    if (!hasVisibleSelectedText(captured.range, viewport, viewportRect)) return null;
    const citation: AssistantCitation = {
      version: 1,
      ...threadRef,
      messageId: MessageId.make(messageId),
      ...captured.selector,
    };
    return {
      rects: Array.from(captured.range.getClientRects()),
      tooLong: citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH,
      value: {
        citation,
        sourceAnchor: { source: captured.source, range: captured.range, viewport },
      },
    };
  };

  return (
    <SelectionCiteButton
      surface={viewport}
      resolve={resolve}
      // Tab belongs to the foreground chat; a background timeline only follows its selection.
      tabToCite={!backgroundThread}
      onCite={({ citation, sourceAnchor }) => {
        if (!onCite(citation, sourceAnchor)) return false;
        window.getSelection()?.removeAllRanges();
        return true;
      }}
    />
  );
}
