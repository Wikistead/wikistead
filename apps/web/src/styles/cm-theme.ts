import { EditorView } from "@codemirror/view";

// CSS-variable-driven CodeMirror theme for every surface (source, live preview, published view).
// Colours come from the design tokens, so a light/dark switch needs no new EditorView and leaves the
// collab connection and presence alone. Covers editor chrome only. Syntax colours come from the
// language highlightStyle.
//
// Caret and selection are separate so nested editors, which must stay transparent, can use them
// without the background. Without it they fall back to CodeMirror's light selection (#d7d4f0), which
// is unreadable in dark mode.
const CARET_AND_SELECTION = {
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--fg)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "var(--selection)",
  },
};
export const cmSelectionTheme = EditorView.theme(CARET_AND_SELECTION);

export const cmTheme = EditorView.theme({
  "&": { color: "var(--fg)", backgroundColor: "var(--bg)" },
  // `--font-body` resolves to `--font-body-vim` while vim-mono is on (tokens.css): a monospace face
  // with full-width glyphs exactly 2x half-width, so vim columns line up.
  ".cm-content": { caretColor: "var(--fg)", fontFamily: "var(--font-body)" }, // prose = --font-body (locale/user)
  ...CARET_AND_SELECTION,
  ".cm-gutters": { backgroundColor: "var(--panel)", color: "var(--fg-dim)", border: "none" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--fg) 6%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--panel-2)" },
  ".cm-lineNumbers .cm-gutterElement": { color: "var(--fg-dim)" },
});
