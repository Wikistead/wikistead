import { EditorView, Decoration, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import i18n from "../../i18n";
import { notify } from "../../ui/toast";
import { extractHeadings } from "../headings";

// Hover icon on each heading that copies its anchor URL, slugified as in the TOC and public reader.
// The URL is origin + pathname only, so it never carries ?edit=1.

// Lucide link glyph, as in the public reader.
export const HEADING_LINK_ICON = '<svg width="0.8em" height="0.8em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>';

export function headingAnchorUrl(slug: string): string {
  return `${window.location.origin}${window.location.pathname}#${encodeURIComponent(slug)}`;
}

class HeadingAnchorWidget extends WidgetType {
  constructor(readonly slug: string) { super(); }
  // Compare by slug so re-renders don't rebuild the DOM.
  eq(other: HeadingAnchorWidget): boolean { return other.slug === this.slug; }
  toDOM(): HTMLElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cm-lp-heading-anchor";
    btn.setAttribute("aria-label", i18n.t("toc.copyAnchor"));
    btn.dataset.tip = i18n.t("toc.copyAnchor");
    btn.setAttribute("data-testid", "heading-anchor-copy");
    btn.dataset.slug = this.slug;
    btn.innerHTML = HEADING_LINK_ICON; // constant SVG
    // Stop mousedown so a click never moves the caret or the selection.
    btn.addEventListener("mousedown", (e) => { e.stopPropagation(); e.preventDefault(); });
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      void navigator.clipboard?.writeText(headingAnchorUrl(this.slug))
        .then(() => notify.success(i18n.t("toast.copied")))
        .catch(() => { /* clipboard unavailable or denied */ });
    });
    return btn;
  }
  ignoreEvent(): boolean { return true; }
}

function buildDecos(view: EditorView): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  for (const h of extractHeadings(view.state)) {
    const lineTo = view.state.doc.lineAt(h.from).to;
    b.add(lineTo, lineTo, Decoration.widget({ widget: new HeadingAnchorWidget(h.slug), side: 1 }));
  }
  return b.finish();
}

const headingAnchorTheme = EditorView.baseTheme({
  ".cm-lp-heading-anchor": {
    // The icon is taller than the cap height, so rest it on the baseline.
    verticalAlign: "baseline",
    opacity: "0",
    border: "none",
    background: "transparent",
    color: "var(--fg-dim, #888)",
    cursor: "pointer",
    padding: "0", // the left gap comes from margin-left only
    marginLeft: "0.15em",
    transition: "opacity 120ms",
    // Inherit font-size so the icon scales with h1-h6.
    fontSize: "inherit",
    lineHeight: "1",
  },
  ".cm-line:hover .cm-lp-heading-anchor, .cm-lp-heading-anchor:focus-visible": { opacity: "1" },
  ".cm-lp-heading-anchor:hover": { color: "var(--fg)" },
  // Touch screens have no hover, so keep it visible.
  "@media (hover: none)": { ".cm-lp-heading-anchor": { opacity: "0.6" } },
});

export const headingAnchors: Extension = [
  ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) { this.decorations = buildDecos(view); }
      update(u: ViewUpdate) {
        // Also on parse tree growth, for headings parsed after first paint.
        if (u.docChanged || syntaxTree(u.state).length !== syntaxTree(u.startState).length) {
          this.decorations = buildDecos(u.view);
        }
      }
    },
    { decorations: (v) => v.decorations },
  ),
  headingAnchorTheme,
];
