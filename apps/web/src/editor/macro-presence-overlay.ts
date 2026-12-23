import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import * as Y from "yjs";
import { ySyncFacet } from "y-codemirror.next";
import { livePreview, macroPresence, ATOM_BOX_CLASS } from "./live-preview/decorations";
import { islandEditAnchor } from "./live-preview/macro-edit";
import { initials } from "../ui/avatar";

// Outline and avatars for peers in a macro block, from `macroEdit` awareness (macro-presence.ts) and
// remote carets. Read-only, in its own layer: a re-entrant dispatch from the awareness handler
// breaks yCollab cursor sync.

export interface BlockRange { readonly from: number; readonly to: number }
export interface OverlayPeer { readonly name: string; readonly color: string; readonly picture?: string | null; readonly key: string }
export interface ModalPeer { readonly anchor: string; readonly name: string; readonly color: string }
export interface CaretPeer { readonly head: number; readonly name: string; readonly color: string; readonly picture?: string | null }

// block.from → peers, deduplicated. A modal anchor matches the block starting there, else the one
// containing it.
export function resolvePresenceBlocks(
  modal: readonly ModalPeer[],
  carets: readonly CaretPeer[],
  blocks: readonly BlockRange[],
): Map<number, OverlayPeer[]> {
  const out = new Map<number, OverlayPeer[]>();
  const add = (from: number, peer: OverlayPeer) => {
    let arr = out.get(from);
    if (!arr) { arr = []; out.set(from, arr); }
    if (!arr.some((p) => p.key === peer.key)) arr.push(peer);
  };
  for (const m of modal) {
    const anchor = Number(m.anchor);
    if (!Number.isFinite(anchor)) continue;
    const block = blocks.find((b) => b.from === anchor) ?? blocks.find((b) => b.from <= anchor && anchor <= b.to);
    if (block) add(block.from, { name: m.name, color: m.color, key: `${m.name}:${m.color}` });
  }
  for (const c of carets) {
    const block = blocks.find((b) => b.from <= c.head && c.head <= b.to);
    if (block) add(block.from, { name: c.name, color: c.color, picture: c.picture, key: `${c.name}:${c.color}` });
  }
  return out;
}

// Resolved as remote-cursors.ts does.
function remoteCaretPeers(view: EditorView): CaretPeer[] {
  const conf = view.state.facet(ySyncFacet) as
    | { ytext: Y.Text; awareness: { getStates(): Map<number, Record<string, unknown>>; doc: { clientID: number } } }
    | undefined;
  if (!conf) return [];
  const { ytext, awareness } = conf;
  const ydoc = ytext.doc;
  if (!ydoc || !awareness) return [];
  const out: CaretPeer[] = [];
  awareness.getStates().forEach((state, clientId) => {
    if (clientId === awareness.doc.clientID) return; // self
    const cursor = state["cursor"] as { head?: unknown } | undefined;
    if (cursor?.head == null) return;
    const head = Y.createAbsolutePositionFromRelativePosition(cursor.head as Y.RelativePosition, ydoc);
    if (head == null || head.type !== ytext) return;
    const u = (state["user"] as { name?: string; color?: string; picture?: string | null }) || {};
    out.push({ head: head.index, name: String(u.name ?? "Anonymous"), color: String(u.color ?? "#30bced"), picture: u.picture ?? null });
  });
  return out;
}

// `chipOnly`: avatars only, for macros shown expanded here (no box to outline).
interface Rect { readonly top: number; readonly left: number; readonly width: number; readonly height: number; readonly peers: OverlayPeer[]; readonly chipOnly?: boolean }

const macroPresenceOverlayPlugin = ViewPlugin.fromClass(
  class {
    layer: HTMLElement;
    constructor(view: EditorView) {
      this.layer = document.createElement("div");
      this.layer.className = "cm-macro-presence-layer";
      this.layer.setAttribute("aria-hidden", "true");
      view.scrollDOM.appendChild(this.layer);
      this.schedule(view);
    }
    update(u: ViewUpdate) { this.schedule(u.view); }
    schedule(view: EditorView) {
      view.requestMeasure({ key: this, read: () => this.read(view), write: (rects) => this.write(rects) });
    }
    // Layer-relative on every update, so scroll corrects itself.
    read(view: EditorView): Rect[] {
      const pres = view.state.facet(macroPresence);
      const modal = pres ? pres.peers() : [];
      const carets = remoteCaretPeers(view);
      if (!modal.length && !carets.length) return [];
      const blocks = view.state.field(livePreview, false)?.blocks ?? [];
      if (!blocks.length) return [];
      const byBlock = resolvePresenceBlocks(modal, carets, blocks);
      if (!byBlock.size) return [];
      const layerRect = this.layer.getBoundingClientRect();
      // Outline the box the local selection ring uses (ATOM_BOX_CLASS), matched by top and height.
      const wraps = Array.from(view.contentDOM.querySelectorAll<HTMLElement>(`.${ATOM_BOX_CLASS}`)).map(
        (el) => ({ el, rect: el.getBoundingClientRect() }),
      );
      const out: Rect[] = [];
      for (const b of blocks) {
        const peers = byBlock.get(b.from);
        if (!peers || !peers.length) continue;
        const to = Math.min(b.to, view.state.doc.length);
        const a = view.coordsAtPos(b.from, 1);
        const z = view.coordsAtPos(to, -1);
        if (!a || !z) continue;
        const blockH = Math.max(z.bottom - a.top, 12);
        const candidates = wraps.filter((w) => Math.abs(w.rect.top - a.top) < 8);
        const wrap = candidates.sort(
          (x, y) => Math.abs(x.rect.height - blockH) - Math.abs(y.rect.height - blockH),
        )[0];
        if (wrap) {
          out.push({
            top: wrap.rect.top - layerRect.top,
            left: wrap.rect.left - layerRect.left,
            width: wrap.rect.width,
            height: wrap.rect.height,
            peers,
          });
          continue;
        }
        // No box (expanded or island open): place just the avatar, a full-width outline would mislead.
        out.push({
          top: a.top - layerRect.top,
          left: a.left - layerRect.left,
          width: 1,
          height: Math.min(blockH, 20),
          peers,
          chipOnly: true,
        });
      }
      return out;
    }
    // Full rebuild, since peers change rarely. Uses the first peer's colour.
    write(rects: Rect[]) {
      this.layer.replaceChildren();
      for (const r of rects) {
        const box = document.createElement("div");
        box.className = r.chipOnly ? "cm-macro-presence-box cm-macro-presence-box-chip" : "cm-macro-presence-box";
        box.setAttribute("data-testid", "macro-presence");
        if (r.chipOnly) box.setAttribute("data-chip-only", "1");
        box.style.top = `${Math.round(r.top)}px`;
        box.style.left = `${Math.round(r.left)}px`;
        box.style.width = `${Math.round(r.width)}px`;
        box.style.height = `${Math.round(r.height)}px`;
        box.style.setProperty("--mp-color", r.peers[0]!.color);
        const stack = document.createElement("div");
        stack.className = "cm-macro-presence-avatars";
        for (const p of r.peers) {
          const chip = document.createElement("span");
          chip.className = "cm-macro-presence-avatar";
          chip.style.background = p.color;
          chip.dataset.tip = p.name;
          if (p.picture) {
            const img = document.createElement("img");
            img.src = p.picture;
            img.referrerPolicy = "no-referrer";
            img.alt = "";
            img.addEventListener("error", () => { img.remove(); chip.setAttribute("data-initials", initials(p.name)); });
            chip.appendChild(img);
          } else {
            chip.setAttribute("data-initials", initials(p.name));
          }
          stack.appendChild(chip);
        }
        box.appendChild(stack);
        this.layer.appendChild(box);
      }
    }
    destroy() { this.layer.remove(); }
  },
);

const macroPresenceOverlayTheme = EditorView.baseTheme({
  // Zero-size layer. Children never take input.
  ".cm-macro-presence-layer": { position: "absolute", top: "0", left: "0", width: "0", height: "0", pointerEvents: "none", zIndex: "4" },
  // Matches .cm-lp-atom-sel (decorations.ts). Keep the two in sync.
  ".cm-macro-presence-box": {
    position: "absolute",
    boxSizing: "border-box",
    outline: "2px solid var(--mp-color, #30bced)",
    outlineOffset: "1px",
    borderRadius: "4px",
    boxShadow: "0 0 0 5px color-mix(in srgb, var(--mp-color, #30bced) 22%, transparent)",
    pointerEvents: "none",
  },
  ".cm-macro-presence-box-chip": { outline: "none", borderRadius: "0", boxShadow: "none" },
  // Top-right, away from the ✎ button. Chip-only anchors are 1px, so align left.
  ".cm-macro-presence-box-chip .cm-macro-presence-avatars": { right: "auto", left: "0" },
  ".cm-macro-presence-avatars": { position: "absolute", top: "-11px", right: "6px", display: "inline-flex", flexDirection: "row-reverse", gap: "0", pointerEvents: "none" },
  ".cm-macro-presence-avatar": {
    width: "20px",
    height: "20px",
    marginLeft: "-6px",
    borderRadius: "50%",
    border: "2px solid var(--panel, #fff)",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    color: "#fff",
    fontSize: "9px",
    fontWeight: "700",
    textTransform: "uppercase",
    lineHeight: "1",
    boxShadow: "0 1px 2px rgba(0,0,0,0.3)",
  },
  ".cm-macro-presence-avatar::before": { content: "attr(data-initials)" },
  ".cm-macro-presence-avatar img": { width: "100%", height: "100%", objectFit: "cover", display: "block" },
});

export const macroPresenceOverlay = [macroPresenceOverlayTheme, macroPresenceOverlayPlugin];

// Publishes the local open edit island as `macroEdit`, as macro-modal.ts does. Writes only when its
// own anchor changes, so it never overwrites the modal's value.
const macroPresencePublisherPlugin = ViewPlugin.fromClass(
  class {
    published: string | null = null;
    constructor(readonly view: EditorView) { this.sync(view); }
    update(u: ViewUpdate) { this.sync(u.view); }
    sync(view: EditorView) {
      const anchor = islandEditAnchor(view.state);
      if (anchor === this.published) return;
      this.published = anchor;
      view.state.facet(macroPresence)?.set(anchor);
    }
    // Clear so peers don't keep a stale chip.
    destroy() { if (this.published !== null) { this.published = null; this.view.state.facet(macroPresence)?.set(null); } }
  },
);

export const macroPresencePublisher = macroPresencePublisherPlugin;
