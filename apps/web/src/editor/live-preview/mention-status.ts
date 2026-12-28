import { syntaxTree } from "@codemirror/language";
import { StateEffect, type EditorState } from "@codemirror/state";
import { Decoration, type DecorationSet, type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import i18n from "../../i18n";
import { linkHref, memberStatusResolver, mentionMemberId } from "./decorations";
import { treeChanged } from "./tree-changed";

// Mention status as a display-only mark over the mention chip, cached per id and fetched for the
// viewport. A non-member looks like plain text, and a member who cannot view the page is muted. A failed
// lookup leaves the chip unchanged.

/** Mirrors the server's MEMBER_STATUS_MAX_IDS; an over-cap request is refused. */
export const MEMBER_STATUS_REQUEST_CAP = 200;

export function collectMentions(state: EditorState, ranges?: readonly { from: number; to: number }[]): { from: number; to: number; id: string }[] {
  const out: { from: number; to: number; id: string }[] = [];
  const seen = new Set<number>();
  const enter = (node: { name: string; from: number; to: number }) => {
    if (node.name !== "Link" || seen.has(node.from)) return;
    const href = linkHref(state.doc.sliceString(node.from, node.to));
    const id = href ? mentionMemberId(href) : null;
    if (id) { seen.add(node.from); out.push({ from: node.from, to: node.to, id }); }
  };
  if (!ranges) syntaxTree(state).iterate({ enter });
  else for (const r of ranges) syntaxTree(state).iterate({ from: r.from, to: r.to, enter });
  return out;
}

const bump = StateEffect.define<null>();
const inertMark = () => Decoration.mark({ class: "cm-lp-mention-inert" });
// Built per call so the tooltip follows the active UI language.
const unseenMark = () => Decoration.mark({ class: "cm-lp-mention-unseen", attributes: { title: i18n.t("bodyMention.notNotified") } });

type Known = { live: boolean; canView: boolean | null };

class MentionStatusPlugin {
  decorations: DecorationSet = Decoration.none;
  #known = new Map<string, Known>();
  #pending = new Set<string>();
  constructor(readonly view: EditorView) {
    this.decorations = this.build();
    this.fetchUnknown();
  }
  update(u: ViewUpdate) {
    if (u.docChanged || u.viewportChanged || treeChanged(u) || u.transactions.some((t) => t.effects.some((e) => e.is(bump)))) {
      this.decorations = this.build();
      this.fetchUnknown();
    }
  }
  build(): DecorationSet {
    const decos = [];
    for (const m of collectMentions(this.view.state)) {
      const k = this.#known.get(m.id);
      if (!k) continue;
      if (!k.live) decos.push(inertMark().range(m.from, m.to));
      else if (k.canView === false) decos.push(unseenMark().range(m.from, m.to));
    }
    return Decoration.set(decos, true);
  }
  fetchUnknown() {
    const resolve = this.view.state.facet(memberStatusResolver);
    if (!resolve) return; // not a member surface
    const batch: string[] = [];
    for (const m of collectMentions(this.view.state, this.view.visibleRanges)) {
      if (batch.length >= MEMBER_STATUS_REQUEST_CAP) break;
      if (this.#known.has(m.id) || this.#pending.has(m.id) || batch.includes(m.id)) continue;
      batch.push(m.id);
    }
    if (!batch.length) return;
    batch.forEach((id) => this.#pending.add(id));
    void resolve(batch).then((r) => {
      batch.forEach((id) => this.#pending.delete(id));
      if (!r) return;
      for (const id of batch) this.#known.set(id, { live: r.live.has(id), canView: r.canView ? r.canView.has(id) : null });
      try { this.view.dispatch({ effects: bump.of(null) }); } catch { /* view torn down mid-fetch */ }
    });
  }
}

export const mentionStatus = ViewPlugin.fromClass(MentionStatusPlugin, { decorations: (v) => v.decorations });
