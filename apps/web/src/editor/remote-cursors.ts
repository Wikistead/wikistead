import { EditorView, ViewPlugin, Decoration, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { Range } from "@codemirror/state";
import * as Y from "yjs";
import { ySyncFacet } from "y-codemirror.next";
import { initials } from "../ui/avatar";

// Name/avatar flags at remote carets, a read-only overlay on yCollab (which does sync, carets and
// cleanup). yCollab dispatches on every awareness change, so no listener is needed.

interface PresenceUser {
  name?: string;
  color?: string;
  picture?: string | null;
}

class RemoteCursorWidget extends WidgetType {
  constructor(readonly user: PresenceUser) {
    super();
  }
  // Re-create only when the visible identity changes.
  eq(o: RemoteCursorWidget): boolean {
    return o.user.name === this.user.name && o.user.color === this.user.color && o.user.picture === this.user.picture;
  }
  toDOM(): HTMLElement {
    const color = this.user.color || "#30bced";
    const name = this.user.name || "Anonymous";

    // Zero-width anchor, like yCollab's caret info.
    const anchor = document.createElement("span");
    anchor.className = "cm-remoteCursorFlag";
    anchor.style.setProperty("--rc-color", color);

    const pill = document.createElement("span");
    pill.className = "cm-remoteCursorPill";

    const av = document.createElement("span");
    av.className = "cm-remoteCursorAvatar";
    if (this.user.picture) {
      // Loaded by the browser (no proxy, no SSRF). Shows initials if it fails.
      const img = document.createElement("img");
      img.src = this.user.picture;
      img.referrerPolicy = "no-referrer";
      img.alt = "";
      img.addEventListener("error", () => { img.remove(); av.setAttribute("data-initials", initials(name)); });
      av.appendChild(img);
    } else {
      av.setAttribute("data-initials", initials(name));
    }

    const label = document.createElement("span");
    label.className = "cm-remoteCursorName";
    // CSS generated content keeps names out of text walks (CM offsets, find, innerText).
    label.setAttribute("data-name", name);

    pill.appendChild(av);
    pill.appendChild(label);
    anchor.appendChild(pill);
    return anchor;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

const remoteCursorsPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    // The same ytext/awareness yCollab uses.
    conf: { ytext: Y.Text; awareness: { getStates: () => Map<number, Record<string, unknown>>; doc: { clientID: number } } } | undefined;

    constructor(view: EditorView) {
      this.conf = view.state.facet(ySyncFacet) as never;
      this.decorations = this.build(view);
    }
    update(update: ViewUpdate) {
      this.decorations = this.build(update.view);
    }
    build(_view: EditorView): DecorationSet {
      const conf = this.conf;
      if (!conf) return Decoration.none;
      const ytext = conf.ytext;
      const ydoc = ytext.doc;
      const awareness = conf.awareness;
      if (!ydoc || !awareness) return Decoration.none;
      const decos: Range<Decoration>[] = [];
      awareness.getStates().forEach((state, clientid) => {
        if (clientid === awareness.doc.clientID) return; // self
        const cursor = state.cursor as { head?: unknown } | undefined;
        if (cursor == null || cursor.head == null) return;
        // Same offset mapping as yCollab.
        const head = Y.createAbsolutePositionFromRelativePosition(cursor.head as Y.RelativePosition, ydoc);
        if (head == null || head.type !== ytext) return;
        const user = (state.user as PresenceUser) || {};
        decos.push(Decoration.widget({ widget: new RemoteCursorWidget(user), side: 1 }).range(head.index));
      });
      return Decoration.set(decos, true);
    }
  },
  { decorations: (v) => v.decorations },
);

// Flag above the caret, with pointer-events off.
const remoteCursorsTheme = EditorView.baseTheme({
  ".cm-remoteCursorFlag": {
    position: "relative",
    display: "inline-block",
    width: "0",
    height: "0",
    verticalAlign: "text-top",
  },
  ".cm-remoteCursorPill": {
    position: "absolute",
    bottom: "0.1em",
    left: "-1px",
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    maxWidth: "180px",
    padding: "1px 7px 1px 1px",
    borderRadius: "999px",
    background: "var(--rc-color)",
    color: "#fff",
    fontSize: "11px",
    fontWeight: "600",
    lineHeight: "1.45",
    whiteSpace: "nowrap",
    boxShadow: "0 1px 3px rgba(0,0,0,0.35)",
    pointerEvents: "none",
    userSelect: "none",
    zIndex: "5",
  },
  ".cm-remoteCursorAvatar": {
    width: "15px",
    height: "15px",
    flex: "none",
    borderRadius: "50%",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    background: "#fff",
    color: "var(--rc-color)",
    fontSize: "8px",
    fontWeight: "700",
    textTransform: "uppercase",
    lineHeight: "1",
  },
  // Generated content, invisible to text walks.
  ".cm-remoteCursorAvatar::before": {
    content: "attr(data-initials)",
  },
  ".cm-remoteCursorAvatar img": {
    width: "100%",
    height: "100%",
    objectFit: "cover",
    display: "block",
  },
  ".cm-remoteCursorName": {
    overflow: "hidden",
    textOverflow: "ellipsis",
    maxWidth: "150px",
  },
  ".cm-remoteCursorName::after": {
    content: "attr(data-name)",
  },
  // Our flag replaces yCollab's hover label.
  ".cm-ySelectionInfo": {
    display: "none !important",
  },
});

// Add after yCollab.
export const remoteCursors = [remoteCursorsTheme, remoteCursorsPlugin];
