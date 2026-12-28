import type { DirectiveMacro } from "./registry";
import { transcludeHtmlRender } from "@wikistead/macro-render";
import { macroPlaceholder, showPlaceholder } from "./placeholder";

// :::embed-page embeds a page by id. The host resolves it through a route that checks `view` on the
// embedded page. Unviewable and missing look the same.
export const transcludeMacro: DirectiveMacro = {
  kind: "directive",
  nameKey: "macro.name.pageEmbed",
  name: "embed-page",
  loadingShape: "rows",
  exportFidelity: "preserve", // plain text, lossless
  revealOnCursor: true, // to edit the id in place
  // A caret selects the atom.
  atomSelectable: true,
  liveRender: (body) => {
    const el = document.createElement("div");
    el.className = "cm-lp-macro cm-lp-embed-page";
    el.setAttribute("data-testid", "macro-embed-page");
    // The host replaces this once resolved.
    showPlaceholder(el, transcludeMacro, body.trim() ? "loading" : "empty-page");
    return el;
  },
  // Carries the escaped target id, which the server resolves.
  htmlRender: transcludeHtmlRender,
  // "transclude" stays a search keyword.
  slash: { labelKey: "palette.transclude", keywords: "embed page 埋め込み 埋込 transclude include reference link", insert: ":::embed-page\n\n:::", caret: 14 },
};
