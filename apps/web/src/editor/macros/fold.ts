import { codeFolding, foldService } from "@codemirror/language";
import { macroFenceAt } from "./fence";
import { ICON_CHEVRON_RIGHT } from "./md-render";

// Macro folding on CodeMirror's folding (vim `za`/`zo`, see vim-fold.ts): the whole block becomes a
// one-line summary. Display only.

// Any line inside folds the whole block.
const macroFoldService = foldService.of((state, lineStart) => {
  const fence = macroFenceAt(state, lineStart);
  return fence ? { from: fence.from, to: fence.to } : null;
});

const macroCodeFolding = codeFolding({
  preparePlaceholder: (state, range) => {
    const fence = macroFenceAt(state, range.from);
    return fence ? fence.macro.summary(fence.body) : "Folded";
  },
  placeholderDOM: (_view, onclick, prepared: string) => {
    const span = document.createElement("span");
    span.className = "cm-lp-macro-folded";
    span.setAttribute("data-testid", "macro-folded");
    span.innerHTML = ICON_CHEVRON_RIGHT; // trusted constant
    const text = document.createElement("span");
    text.textContent = prepared;
    span.appendChild(text);
    span.dataset.tip = "Expand";
    span.onclick = onclick; // CM unfolds
    return span;
  },
});

export const macroFold = [macroCodeFolding, macroFoldService];

// No auto-fold on load: diagrams must show when the page opens.
