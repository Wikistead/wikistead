// Syntax-tree link lookup shared by link edit, unlink, the nesting guard, the context menu and paste.
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";

export interface LinkHit {
  /** the whole `[label](url)` node */
  from: number;
  to: number;
  /** the label text range (between the brackets) */
  labelFrom: number;
  labelTo: number;
  /** the URL child range. Equals the node range when the Link has no URL child (reference links). */
  urlFrom: number;
  urlTo: number;
  /** true when a URL child exists (inline links, wks-attachment refs), false for `[a][ref]` */
  hasUrl: boolean;
}

/**
* Every Markdown `Link` that [from,to] touches, in order. Iterates the range instead of walking
* ancestors, since both ends can lie outside the link. A cursor at a link's edge counts as inside.
* Autolinks, bare URLs and images are excluded.
*/
export function linksTouching(state: EditorState, from: number, to: number): LinkHit[] {
  const tree = syntaxTree(state);
  // probe one character each side of a collapsed cursor
  const probeFrom = from === to ? Math.max(0, from - 1) : from;
  const probeTo = from === to ? Math.min(state.doc.length, to + 1) : to;
  const hits: LinkHit[] = [];
  tree.iterate({
    from: probeFrom,
    to: probeTo,
    enter: (n) => {
      if (n.name !== "Link") return;
      let urlFrom = n.from, urlTo = n.to, hasUrl = false;
      let labelFrom = n.from, labelTo = n.to;
      const cur = n.node.cursor();
      if (cur.firstChild()) {
        // LinkMark children delimit the label: [ label ]( url )
        const marks: { from: number; to: number }[] = [];
        do {
          if (cur.name === "URL") { urlFrom = cur.from; urlTo = cur.to; hasUrl = true; }
          if (cur.name === "LinkMark") marks.push({ from: cur.from, to: cur.to });
        } while (cur.nextSibling());
        if (marks.length >= 2) { labelFrom = marks[0]!.to; labelTo = marks[1]!.from; }
      }
      hits.push({ from: n.from, to: n.to, labelFrom, labelTo, urlFrom, urlTo, hasUrl });
    },
  });
  hits.sort((a, b) => a.from - b.from);
  // iterate can enter a node twice
  return hits.filter((h, i) => i === 0 || h.from !== hits[i - 1]!.from || h.to !== hits[i - 1]!.to);
}

/** The first link the range touches, or null. Overlaps resolve to the first link. */
export function linkAt(state: EditorState, from: number, to: number = from): LinkHit | null {
  return linksTouching(state, from, to)[0] ?? null;
}

/** The label text of a hit (what unlink leaves behind). */
export function linkLabel(state: EditorState, hit: LinkHit): string {
  return state.doc.sliceString(hit.labelFrom, hit.labelTo);
}

/** The URL text of a hit ("" for reference links). */
export function linkUrl(state: EditorState, hit: LinkHit): string {
  return hit.hasUrl ? state.doc.sliceString(hit.urlFrom, hit.urlTo) : "";
}
