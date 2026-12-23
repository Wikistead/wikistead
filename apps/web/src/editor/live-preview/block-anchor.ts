import { RangeSetBuilder } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

// A block-reference anchor is a trailing ` ^<id>` (id: [a-z0-9-]{3,24}) on a block's last line, plain
// text so it round-trips through other tools. Hidden by a display-only decoration, revealed while the
// caret is on the line.

const BLOCK_ANCHOR_RE = /[ \t]\^[a-z0-9-]{3,24}$/; // ` ^<id>` at the very end of a line

class BlockAnchorPlugin {
  decorations: DecorationSet;
  constructor(readonly view: EditorView) { this.decorations = this.build(); }
  update(u: ViewUpdate) {
    if (u.docChanged || u.viewportChanged || u.selectionSet) this.decorations = this.build();
  }
  build(): DecorationSet {
    const b = new RangeSetBuilder<Decoration>();
    const readOnly = this.view.state.readOnly;
    const sel = this.view.state.selection.main;
    for (const { from, to } of this.view.visibleRanges) {
      let pos = from;
      while (pos <= to) {
        const line = this.view.state.doc.lineAt(pos);
        const m = BLOCK_ANCHOR_RE.exec(line.text);
        if (m) {
          const markFrom = line.from + m.index;
          const caretOnLine = !readOnly && sel.from <= line.to && sel.to >= line.from;
          if (!caretOnLine) b.add(markFrom, line.to, Decoration.replace({}));
        }
        pos = line.to + 1;
      }
    }
    return b.finish();
  }
}

// Shared by the edit surface (reveals on the caret line) and read-only views (always hidden).
export const blockAnchors = ViewPlugin.fromClass(BlockAnchorPlugin, { decorations: (v) => v.decorations });
