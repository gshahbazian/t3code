import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionActionPosition,
  type SelectionActionPoint,
} from "~/lib/selectionActions";
import { Button } from "../ui/button";

export interface FileTextSelection<T> {
  /** The selection's client rects, one per line box. */
  readonly rects: readonly DOMRect[];
  readonly value: T;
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

/** Offers to cite the text selected in a file surface, as chat does for assistant replies. */
export function FileSelectionCiteButton<T>({
  surfaceRef,
  resolve,
  onCite,
  tabToCite = false,
  isCiteShortcut,
}: {
  surfaceRef: RefObject<HTMLElement | null>;
  /** Reads the surface's current selection, or `null` when it holds nothing to cite. */
  resolve: () => FileTextSelection<T> | null;
  onCite: (value: T, anchor: DOMRect) => void;
  /** Tab moves focus to the button while it shows; an editor keeps Tab for indenting. */
  tabToCite?: boolean;
  /** A shortcut that cites the surface's selection directly, for an editor that keeps Tab. */
  isCiteShortcut?: (event: KeyboardEvent) => boolean;
}) {
  const [selection, setSelection] = useState<{
    value: T;
    anchor: DOMRect;
    position: SelectionActionPoint;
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

  const update = useEffectEvent((pointer: SelectionActionPoint | null) => {
    const surface = surfaceRef.current;
    const resolved = surface && resolve();
    if (!surface || !resolved) {
      setSelection(null);
      return;
    }
    const bounds = surface.getBoundingClientRect();
    const rects = resolved.rects.filter((rect) => isSelectionRectVisible(rect, [bounds]));
    const last = rects.at(-1);
    if (!last) {
      setSelection(null);
      return;
    }
    setSelection({
      value: resolved.value,
      anchor: last,
      position: resolveSelectionActionPosition({
        bounds,
        selectionRect: last,
        pointer: pointerOnLines(pointer, rects),
        viewport: { width: window.innerWidth, height: window.innerHeight },
      }),
    });
  });

  const citeFromShortcut = useEffectEvent((event: KeyboardEvent): boolean => {
    const surface = surfaceRef.current;
    if (!surface?.contains(event.target as Node) || !isCiteShortcut?.(event)) return false;
    const resolved = resolve();
    const anchor = resolved?.rects.at(-1);
    if (!resolved || !anchor) return false;
    actionsRef.current?.cancel();
    setSelection(null);
    onCite(resolved.value, anchor);
    return true;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and pointer events to track text selections in the surface
  useEffect(() => {
    const surface = surfaceRef.current;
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
  }, [surfaceRef, tabToCite]);

  if (!selection) return null;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  return createPortal(
    <Button
      ref={buttonRef}
      type="button"
      size="xs"
      variant="glass"
      aria-label={gt`Cite selected lines`}
      className="fixed z-50 max-w-[calc(100vw-1rem)]"
      style={{ left: selection.position.x, top: selection.position.y }}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        dismiss();
        onCite(selection.value, selection.anchor);
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <QuoteIcon aria-hidden="true" className="size-3.5" />
      {gt({ context: "verb, button that quotes the selected text" })`Cite`}
    </Button>,
    document.body,
  );
}
