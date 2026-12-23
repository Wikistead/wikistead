import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { FIGURE_CLASS, READONLY_CLASS, isFigure, openFigure } from "../macros/figure";

// On a read-only surface a click on a figure opens the viewer. Delegated from the editor root so nested
// figures work, and `readOnly` is read at click time because Reading reuses the editing DOM.
function figureAt(target: EventTarget | null): HTMLElement | null {
  const el = target instanceof Element ? target : null;
  if (!el || el.closest("a, button, .cm-lp-link")) return null; // a link keeps being a link
  if (!el.closest("svg, img")) return null; // the blank space beside a narrow figure is not the figure
  const host = el.closest<HTMLElement>(`.${FIGURE_CLASS}`) ?? el.closest<HTMLElement>("img");
  return host && isFigure(host) ? host : null;
}

export const figureClicks: Extension = [
  EditorView.editorAttributes.of((view): Record<string, string> | null => (view.state.readOnly ? { class: READONLY_CLASS } : null)),
  EditorView.domEventHandlers({
    click(e, view) {
      if (!view.state.readOnly || e.button !== 0 || e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
      const host = figureAt(e.target);
      if (!host) return false;
      const sel = host.ownerDocument.getSelection();
      if (sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.getRangeAt(0).intersectsNode(host)) return false; // this click ended a text selection
      return openFigure(host);
    },
    keydown(e, view) {
      if (!view.state.readOnly || (e.key !== "Enter" && e.key !== " ")) return false;
      const el = e.target;
      if (!(el instanceof HTMLImageElement) || !isFigure(el) || !openFigure(el)) return false;
      e.preventDefault();
      return true;
    },
  }),
];
