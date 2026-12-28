import type { DirectiveMacro } from "./registry";
import { html } from "@wikistead/macro-render";
import { macroPlaceholder } from "./placeholder";

// :::children: read-only list of direct child pages. The host resolves it, view-filtered. Public
// pages use a publish-time snapshot.
export const childrenMacro: DirectiveMacro = {
  kind: "directive",
  name: "children",
  loadingShape: "rows",
  exportFidelity: "degrade",
  revealOnCursor: true,
  // Nothing to type, so an atom. Raw source opens via Ctrl+Enter.
  atomSelectable: true,
  capabilities: ["host-list"],
  liveRender: (body, ctx) => {
    // Host slot, so top-level and nested copies share a path.
    const slot = ctx?.hostSlot?.({ kind: "list", source: "children", query: body });
    if (slot) return slot;
    // No slot (export, hover card, anonymous).
    const el = document.createElement("div");
    el.className = "cm-lp-macro cm-lp-query-placeholder";
    el.textContent = macroPlaceholder(childrenMacro, "no-host");
    el.setAttribute("data-testid", "macro-children-placeholder");
    return el;
  },
  htmlRender: () => html``,
  slash: { labelKey: "palette.children", keywords: "children child pages tree list dynamic 子ページ 一覧 動的", insert: ":::children\n:::\n", caret: 16 },
};
