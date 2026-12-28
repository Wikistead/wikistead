import type { DirectiveMacro } from "./registry";
import { html } from "@wikistead/macro-render";
import { macroPlaceholder } from "./placeholder";

// :::tagged lists pages tagged (frontmatter) with the body's first line. The host resolves it through
// the member-only list route, which drops pages the viewer can't view from list and count. Public and
// guest views use a publish-time snapshot.
export const taggedMacro: DirectiveMacro = {
  kind: "directive",
  name: "tagged",
  loadingShape: "rows",
  // Derived, so export degrades to the snapshot.
  exportFidelity: "degrade",
  revealOnCursor: true, // Ctrl+Enter reveals the source
  capabilities: ["host-list"], // host resolves the list
  liveRender: (body, ctx) => {
    // Renderers don't special-case this macro.
    const slot = ctx?.hostSlot?.({ kind: "list", source: "tagged", query: body });
    if (slot) return slot;
    // No slot (export, hover card, anonymous).
    const el = document.createElement("div");
    el.className = "cm-lp-macro cm-lp-query-placeholder";
    el.textContent = macroPlaceholder(taggedMacro, "no-host");
    el.setAttribute("data-testid", "macro-tagged-placeholder");
    return el;
  },
  htmlRender: () => html``,
  slash: { labelKey: "palette.tagged", keywords: "tagged tag list pages dynamic タグ 一覧 動的", insert: ":::tagged\n\n:::", caret: 10 },
};
