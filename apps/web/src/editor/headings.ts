import { syntaxTree, ensureSyntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import type { EditorState, Extension } from "@codemirror/state";
import { slugify } from "@wikistead/macro-render";

// TOC headings from the syntax tree's ATXHeading nodes, so `#` inside code fences is ignored.

export interface Heading {
  level: number; // 1..6
  text: string; // markers stripped
  from: number; // doc offset of the heading line start (scroll target)
  slug: string; // stable, unique id (GitHub-style, deduped)
}

// Shared with server-side section transclusion so anchors match.
export { slugify };

// Parse budget per extraction. Lezer parses lazily, and headingsExtension retries for what a long page
// didn't cover.
// the rest.
const PARSE_BUDGET_MS = 50;

export function extractHeadings(state: EditorState): Heading[] {
  const out: Heading[] = [];
  const seen = new Set<string>();
  // Out of budget: use the partial tree so the UI does not block.
  const tree = ensureSyntaxTree(state, state.doc.length, PARSE_BUDGET_MS) ?? syntaxTree(state);
  tree.iterate({
    enter: (node) => {
      const m = /^ATXHeading([1-6])$/.exec(node.name);
      if (!m) return;
      const level = Number(m[1]);
      const raw = state.doc.sliceString(node.from, node.to);
      const text = raw.replace(/^\s*#{1,6}\s*/, "").replace(/\s+#*\s*$/, "").trim();
      out.push({ level, text, from: state.doc.lineAt(node.from).from, slug: slugify(text || `heading-${out.length + 1}`, seen) });
    },
  });
  return out;
}

// Reports on init and doc change. The background parser extends the tree without a doc change, so
// re-extract on a timer until two runs agree (bounded).
export function headingsExtension(onHeadings: (headings: Heading[]) => void): Extension {
  let inited = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  return EditorView.updateListener.of((u) => {
    if (!inited || u.docChanged) { // not on scroll
      inited = true;
      if (retryTimer != null) { clearTimeout(retryTimer); retryTimer = null; }
      let last = extractHeadings(u.state);
      onHeadings(last);
      let attempts = 0;
      let stableRuns = 0;
      const settle = () => {
        retryTimer = null;
        if (!u.view.dom.isConnected) return; // unmounted
        const next = extractHeadings(u.view.state);
        const changed = next.length !== last.length || next.some((h, i) => h.from !== last[i]!.from || h.text !== last[i]!.text);
        if (changed) {
          last = next;
          onHeadings(next);
          stableRuns = 0;
        } else {
          stableRuns++;
        }
        if (stableRuns < 2 && ++attempts < 8) retryTimer = setTimeout(settle, 120);
      };
      retryTimer = setTimeout(settle, 120);
    }
  });
}
