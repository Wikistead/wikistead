import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView } from "@codemirror/view";

// Highlights for inline comment anchors, in their own state field because the ranges come from comment
// data. The Markdown tree has none of them. Marks map through local edits until the next set replaces them.
export interface CommentRange {
  from: number;
  to: number;
  resolved: boolean;
}

// Sent by the host when the comment set changes.
export const setCommentRanges = StateEffect.define<CommentRange[]>();

const openMark = Decoration.mark({ class: "cm-comment-anchor" });
const resolvedMark = Decoration.mark({ class: "cm-comment-anchor-resolved" });

export const commentHighlights = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setCommentRanges)) {
        deco = Decoration.set(
          e.value
            .filter((r) => r.to > r.from) // skip orphaned/collapsed anchors
            .sort((a, b) => a.from - b.from || a.to - b.to)
            .map((r) => (r.resolved ? resolvedMark : openMark).range(r.from, r.to)),
          true,
        );
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export const commentHighlightTheme = EditorView.baseTheme({
  ".cm-comment-anchor": { borderBottom: "2px solid #4ea1ff", backgroundColor: "rgba(78,161,255,0.10)" },
  ".cm-comment-anchor-resolved": { borderBottom: "2px solid rgba(127,127,127,0.45)" },
});
