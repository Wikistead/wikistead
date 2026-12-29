import { syntaxTree } from "@codemirror/language";
import { StateEffect, type EditorState } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import i18n from "../../i18n";
import { linkHref, linkStatusResolver } from "./decorations";
import { treeChanged } from "./tree-changed";

// Strikes through `/p/<id>` links the viewer cannot view. The link stays clickable. The host reports
// only viewability, so missing and forbidden look the same.

const INTERNAL_LINK_RE = /^\/p\/([^/?#]+)/; // captures the page id
// Built per call so the title follows the current UI language.
const deadMark = () => Decoration.mark({ class: "cm-lp-link-dead", attributes: { title: i18n.t("common.linkTargetNotFound") } });

// Internal links from the syntax tree and `linkHref`. Title auto-links have no Link node.
export function collectInternalLinks(
  state: EditorState,
  // Limits the scan (the fetch passes the viewport). Without it the whole doc is scanned.
  ranges?: readonly { from: number; to: number }[],
): { from: number; to: number; id: string }[] {
  const out: { from: number; to: number; id: string }[] = [];
  const seen = new Set<number>(); // a Link spanning two ranges is visited twice
  const enter = (node: { name: string; from: number; to: number }) => {
    if (node.name !== "Link") return;
    if (seen.has(node.from)) return;
    const href = linkHref(state.doc.sliceString(node.from, node.to));
    if (!href) return;
    const m = INTERNAL_LINK_RE.exec(href);
    if (m) { seen.add(node.from); out.push({ from: node.from, to: node.to, id: m[1]! }); }
  };
  if (!ranges) syntaxTree(state).iterate({ enter });
  else for (const r of ranges) syntaxTree(state).iterate({ from: r.from, to: r.to, enter });
  return out;
}

// Ids for the next request, never more than `cap`: the server rejects an over-cap request.
export function planLinkStatusRequest(
  candidates: readonly { id: string }[],
  known: ReadonlyMap<string, boolean>,
  pending: ReadonlySet<string>,
  cap: number,
): string[] {
  const batch: string[] = [];
  const taken = new Set<string>();
  for (const c of candidates) {
    if (batch.length >= cap) break;
    if (known.has(c.id) || pending.has(c.id) || taken.has(c.id)) continue;
    taken.add(c.id);
    batch.push(c.id);
  }
  return batch;
}

// Mirrors the server's MAX_LINK_STATUS_IDS. The route returns 400 for a longer list, since a
// trimmed id would look dead.
export const LINK_STATUS_REQUEST_CAP = 256;

// Dispatched when a batch resolves.
const bumpDeadLinks = StateEffect.define<null>();

// Caches viewability per id and marks dead links, in the editor and the read-only view.
class DeadLinkPlugin {
  decorations: DecorationSet = Decoration.none;
  #known = new Map<string, boolean>(); // id → viewable (true = alive, false = dead)
  #pending = new Set<string>();
  constructor(readonly view: EditorView) {
    this.decorations = this.build();
    this.fetchUnknown();
  }
  update(u: ViewUpdate) {
    if (u.docChanged || u.viewportChanged || treeChanged(u) || u.transactions.some((t) => t.effects.some((e) => e.is(bumpDeadLinks)))) {
      this.decorations = this.build();
      this.fetchUnknown();
    }
  }
  build(): DecorationSet {
    const decos = [];
    for (const l of collectInternalLinks(this.view.state)) {
      if (this.#known.get(l.id) === false) decos.push(deadMark().range(l.from, l.to));
    }
    return Decoration.set(decos, true);
  }
  fetchUnknown() {
    const resolve = this.view.state.facet(linkStatusResolver);
    if (!resolve) return; // no resolver (e.g. guests): nothing is struck
    // Visible links only: each check costs the server something, and scrolling fetches the rest.
    const batch = planLinkStatusRequest(
      collectInternalLinks(this.view.state, this.view.visibleRanges),
      this.#known, this.#pending, LINK_STATUS_REQUEST_CAP,
    );
    if (!batch.length) return;
    batch.forEach((id) => this.#pending.add(id));
    void resolve(batch).then((viewable) => {
      batch.forEach((id) => this.#pending.delete(id));
      if (!viewable) return; // on failure leave links unmarked. Marking them risks a false "dead".
      for (const id of batch) this.#known.set(id, viewable.has(id));
      try { this.view.dispatch({ effects: bumpDeadLinks.of(null) }); } catch { /* view torn down mid-fetch */ }
    });
  }
}

export const deadLinks = ViewPlugin.fromClass(DeadLinkPlugin, { decorations: (v) => v.decorations });
