import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionActionPosition,
  type SelectionActionPoint,
} from "~/lib/selectionActions";
import { Button } from "./ui/button";

export interface CiteSelection<T> {
  /** The selection's client rects, one per line box. */
  readonly rects: readonly DOMRect[];
  readonly value: T;
  /** Shown disabled, asking the user to shorten the selection. */
  readonly tooLong?: boolean;
}

/** `pointer` when it is on or beside one of `lines`, so the button opens where it points. */
function pointerOnLines(
  pointer: SelectionActionPoint | null,
  lines: readonly DOMRect[],
): SelectionActionPoint | null {
  if (!pointer) return null;
  const onLine = lines.some(
    (line) =>
      pointer.x >= line.left - 8 &&
      pointer.x <= line.right + 8 &&
      pointer.y >= line.top - 8 &&
      pointer.y <= line.bottom + 8,
  );
  if (!onLine) return null;
  return pointer;
}

/**
 * The floating Cite button for text selected inside `surface`. Each surface decides what is
 * citable through `resolve`, which runs again when the user cites so the quote matches what
 * is selected at that moment.
 */
export function SelectionCiteButton<T>({
  surface,
  resolve,
  onCite,
  tabToCite = false,
  isCiteShortcut,
}: {
  surface: HTMLElement | null;
  /** Reads the surface's current selection, or `null` when it holds nothing to cite. */
  resolve: () => CiteSelection<T> | null;
  /** Returns `false` when the quote could not be cited, which keeps the button open. */
  onCite: (value: T, anchor: DOMRect) => boolean | void;
  /** Tab moves focus to the button while it shows; an editor keeps Tab for indenting. */
  tabToCite?: boolean;
  /** A shortcut that cites the surface's selection directly, for an editor that keeps Tab. */
  isCiteShortcut?: (event: KeyboardEvent) => boolean;
}) {
  const [selection, setSelection] = useState<{
    position: SelectionActionPoint;
    tooLong: boolean;
  } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const gt = useGT();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the button DOM node and clamps its position inside the window before paint
  useLayoutEffect(() => {
    const button = buttonRef.current;
    if (!button || !selection) return;
    const rect = button.getBoundingClientRect();
    button.style.left = `${Math.max(8, Math.min(selection.position.x, window.innerWidth - rect.width - 8))}px`;
    button.style.top = `${Math.max(8, Math.min(selection.position.y, window.innerHeight - rect.height - 8))}px`;
  }, [selection]);

  const visibleSelection = useEffectEvent(() => {
    const resolved = surface && resolve();
    if (!surface || !resolved) return null;
    const bounds = surface.getBoundingClientRect();
    const rects = resolved.rects.filter((rect) => isSelectionRectVisible(rect, [bounds]));
    const anchor = rects.at(-1);
    if (!anchor) return null;
    return { resolved, bounds, rects, anchor };
  });

  const update = useEffectEvent((pointer: SelectionActionPoint | null) => {
    const visible = visibleSelection();
    if (!visible) {
      setSelection(null);
      return;
    }
    setSelection({
      tooLong: visible.resolved.tooLong === true,
      position: resolveSelectionActionPosition({
        bounds: visible.bounds,
        selectionRect: visible.anchor,
        pointer: pointerOnLines(pointer, visible.rects),
        viewport: { width: window.innerWidth, height: window.innerHeight },
      }),
    });
  });

  const dismiss = useEffectEvent(() => {
    actionsRef.current?.cancel();
    setSelection(null);
  });

  const cite = useEffectEvent((): boolean => {
    const visible = visibleSelection();
    if (!visible) {
      dismiss();
      return false;
    }
    if (visible.resolved.tooLong) return false;
    if (onCite(visible.resolved.value, visible.anchor) === false) return false;
    dismiss();
    return true;
  });

  const citeFromShortcut = useEffectEvent((event: KeyboardEvent): boolean => {
    if (!surface?.contains(event.target as Node) || !isCiteShortcut?.(event)) return false;
    cite();
    return true;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and pointer events to track text selections in the surface
  useEffect(() => {
    if (!surface) return;
    const actions = observeSelectionActions({
      element: surface,
      getActionElement: () => buttonRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: (pointer) => update(pointer),
      onDismiss: () => setSelection(null),
    });
    actionsRef.current = actions;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (citeFromShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const button = buttonRef.current;
      if (
        !tabToCite ||
        event.key !== "Tab" ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        !button ||
        button.disabled ||
        button.contains(event.target as Node)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      button.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [surface, tabToCite]);

  if (!selection) return null;
  return createPortal(
    <Button
      ref={buttonRef}
      data-selection-cite=""
      type="button"
      size="xs"
      variant="glass"
      disabled={selection.tooLong}
      aria-label={
        selection.tooLong ? gt`Selection is too long to cite` : gt`Cite selection in composer`
      }
      className="fixed z-50 max-w-[calc(100vw-1rem)]"
      style={{ left: selection.position.x, top: selection.position.y }}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => cite()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <QuoteIcon aria-hidden="true" className="size-3.5" />
      {selection.tooLong
        ? gt`Shorten selection`
        : gt({ context: "verb, button that quotes the selected text" })`Cite`}
    </Button>,
    document.body,
  );
}
